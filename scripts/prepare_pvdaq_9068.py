#!/usr/bin/env python3
"""
Reproducible preprocessor & NWP alignment script for GridLens Phase 6D Stage 2E
Second Real-World Solar Benchmark Site: NREL PVDAQ System 9068 (SR_CO, Kersey, CO).

Provenance:
  - Dataset: NREL PVDAQ Public Datasets — 2023 Solar Data Prize (System 9068)
  - DOI: 10.25984/1846021 | License: CC-BY-4.0
  - Location: Kersey, CO, USA (40.3864 N, -104.5512 W, 1407 m, climate Bsk)
  - Capacity: 4,738.0 kW DC | 2 inverters x 1,910 kW AC = 3,820.0 kW nominal AC
  - Mount: Single-axis tracker (tracking='t', axis azimuth=180° N-S)
  - Period: 2024-01-01 to 2025-04-30 (16 months — covers all 4 seasons!)

Note on fixed-tilt vs. single-axis tracker:
  - PVDAQ 9068 is a single-axis tracker (NOT fixed-tilt like PVDAQ 2107).
  - Open-Meteo Previous Runs NWP provides horizontal GHI, DNI, DHI, temp, cloud, wind
    (saved separately under git-ignored data/raw/nwp_open_meteo/pvdaq_9068/).
  - Raw files are NEVER modified or committed.
"""

from __future__ import annotations

import csv
import hashlib
import json
import math
import os
import urllib.parse
import urllib.request
from collections import defaultdict
from datetime import datetime, timedelta, timezone

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
RAW_PV_DIR = os.path.join(REPO_ROOT, "data", "raw", "pvdaq_9068")
RAW_NWP_DIR = os.path.join(REPO_ROOT, "data", "raw", "nwp_open_meteo", "pvdaq_9068")
OUT_DIR = os.path.join(REPO_ROOT, "data", "benchmarks")

OUT_HOURLY = os.path.join(OUT_DIR, "pvdaq_9068_2024_2025_hourly.csv")
OUT_NWP = os.path.join(OUT_DIR, "pvdaq_9068_2024_2025_nwp_gfs.csv")
OUT_MANIFEST = os.path.join(OUT_DIR, "pvdaq_9068_2024_2025_manifest.json")

SITE_ID = "pvdaq_9068"
LAT = 40.3864
LON = -104.5512
AC_POWER_FILE = "9068_ac_power_data_20240101_20250430.csv"
IRR_FILE = "9068_irradiance_data_20240101_20250430.csv"
META_FILE = "9068_system_metadata.json"

INV1_COL = "inverter_1_ac_power_(kw)_inv_150143"
INV2_COL = "inverter_2_ac_power_(kw)_inv_150144"
SUBMOD_COLS = [
    "inverter_module_1.1_ac_power_(kw)_inv_150135",
    "inverter_module_1.2_ac_power_(kw)_inv_150136",
    "inverter_module_1.3_ac_power_(kw)_inv_150137",
    "inverter_module_1.4_ac_power_(kw)_inv_150138",
    "inverter_module_2.1_ac_power_(kw)_inv_150139",
    "inverter_module_2.2_ac_power_(kw)_inv_150140",
    "inverter_module_2.3_ac_power_(kw)_inv_150141",
    "inverter_module_2.4_ac_power_(kw)_inv_150142",
]
POA1_COL = "pyranometer_(class_a)_pad_1_poa_irradiance_temp_compensated_(w/m2)_o_149724"
POA2_COL = "pyranometer_(class_a)_pad_2_poa_irradiance_temp_compensated_(w/m2)_o_149726"

START_DATE = "2024-01-01"
END_DATE = "2025-04-30"
NWP_MODEL = "gfs_seamless"
NWP_VARS = [
    "shortwave_radiation",
    "shortwave_radiation_instant",
    "direct_normal_irradiance_instant",
    "diffuse_radiation_instant",
    "temperature_2m",
    "cloud_cover",
    "wind_speed_10m",
]


def sha256_file(p: str) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for ch in iter(lambda: f.read(65536), b""):
            h.update(ch)
    return h.hexdigest()


def solar_elev_deg(dt_utc: datetime, lat: float = LAT, lon: float = LON) -> float:
    doy = dt_utc.timetuple().tm_yday
    hr = dt_utc.hour + dt_utc.minute / 60.0 + dt_utc.second / 3600.0
    g = (2 * math.pi / 365.0) * (doy - 1 + (hr - 12.0) / 24.0)
    eq = 229.18 * (0.000075 + 0.001868 * math.cos(g) - 0.032077 * math.sin(g) - 0.014615 * math.cos(2 * g) - 0.040849 * math.sin(2 * g))
    decl = 0.006918 - 0.399912 * math.cos(g) + 0.070257 * math.sin(g) - 0.006758 * math.cos(2 * g) + 0.000907 * math.sin(2 * g)
    ha = (((hr * 60.0 + eq + 4.0 * lon) % 1440.0) / 4.0) - 180.0
    la = math.radians(lat)
    s = max(-1.0, min(1.0, math.sin(la) * math.sin(decl) + math.cos(la) * math.cos(decl) * math.cos(math.radians(ha))))
    return math.degrees(math.asin(s))


def pearson(xs: list[float], ys: list[float]) -> float:
    n = len(xs)
    mx, my = sum(xs) / n, sum(ys) / n
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    dx = math.sqrt(sum((x - mx) ** 2 for x in xs))
    dy = math.sqrt(sum((y - my) ** 2 for y in ys))
    return round(num / (dx * dy), 5) if dx and dy else 0.0


def main() -> None:
    os.makedirs(RAW_NWP_DIR, exist_ok=True)
    os.makedirs(OUT_DIR, exist_ok=True)

    # 1. Aggregate summed inverter AC power (inv_1 + inv_2; fixed UTC-7 MST -> UTC)
    #    NOTE: `9068_meter_data_20240101_20250430.csv` was inspected and REJECTED due to:
    #      - Missing Mar 2024 (0 complete hours)
    #      - Register spikes to 14,835 kW at POA=0 in Aug-Sep 2024
    #      - Sign-inverted readings down to -728 kW in Oct-Dec 2024
    #    `inv_1 + inv_2` matches `2 x 1,910 kW = 3,820 kW` nominal AC cleanly across all 16 months!
    meter_by_hr: dict[str, list[float]] = defaultdict(list)
    meter_stats = {"rows": 0, "missing": 0, "duplicates": 0, "negative": 0, "max_kw": -1e9, "min_kw": 1e9, "max_abs_submod_diff_kw": 0.0}
    seen_m = set()
    with open(os.path.join(RAW_PV_DIR, AC_POWER_FILE), "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            meter_stats["rows"] += 1
            ts_str = r["measured_on"].strip()
            if ts_str in seen_m:
                meter_stats["duplicates"] += 1
                continue
            seen_m.add(ts_str)
            s1 = (r.get(INV1_COL) or "").strip()
            s2 = (r.get(INV2_COL) or "").strip()
            if s1 == "" or s2 == "":
                meter_stats["missing"] += 1
                continue
            v = float(s1) + float(s2)
            # Cross-check against sum of 8 sub-modules where complete
            sub_vals = [(r.get(c) or "").strip() for c in SUBMOD_COLS]
            if all(sv != "" for sv in sub_vals):
                diff = abs(v - sum(float(sv) for sv in sub_vals))
                if diff > meter_stats["max_abs_submod_diff_kw"]:
                    meter_stats["max_abs_submod_diff_kw"] = round(diff, 3)
            if v < 0:
                meter_stats["negative"] += 1
            if v > meter_stats["max_kw"]:
                meter_stats["max_kw"] = round(v, 3)
            if v < meter_stats["min_kw"]:
                meter_stats["min_kw"] = round(v, 3)
            dt_utc = datetime.strptime(ts_str, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc) + timedelta(hours=7)
            hr_key = dt_utc.replace(minute=0, second=0).strftime("%Y-%m-%dT%H:%M:%SZ")
            meter_by_hr[hr_key].append(v)

    # 2. Aggregate irradiance (pad_1 primary, pad_2 fallback counted explicitly)
    irr_by_hr: dict[str, list[float]] = defaultdict(list)
    irr_stats = {"rows": 0, "missing_both": 0, "pad2_fallback_used": 0, "duplicates": 0, "negative": 0, "max_wm2": -1e9}
    seen_i = set()
    summer_check: list[tuple[datetime, float]] = []
    with open(os.path.join(RAW_PV_DIR, IRR_FILE), "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            irr_stats["rows"] += 1
            ts_str = r["measured_on"].strip()
            if ts_str in seen_i:
                irr_stats["duplicates"] += 1
                continue
            seen_i.add(ts_str)
            v1 = (r.get(POA1_COL) or "").strip()
            v2 = (r.get(POA2_COL) or "").strip()
            if v1 != "":
                v = float(v1)
            elif v2 != "":
                v = float(v2)
                irr_stats["pad2_fallback_used"] += 1
            else:
                irr_stats["missing_both"] += 1
                continue
            if v < 0:
                irr_stats["negative"] += 1
            if v > irr_stats["max_wm2"]:
                irr_stats["max_wm2"] = v
            dt_local = datetime.strptime(ts_str, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
            if dt_local.month in (6, 7) and dt_local.minute == 0:
                summer_check.append((dt_local, max(0.0, v)))
            dt_utc = dt_local + timedelta(hours=7)
            hr_key = dt_utc.replace(minute=0, second=0).strftime("%Y-%m-%dT%H:%M:%SZ")
            irr_by_hr[hr_key].append(v)

    # Verify UTC offset in summer (June-July): UTC-7 (MST) vs UTC-6 (MDT)
    corr_mst = pearson([max(0.0, math.sin(math.radians(solar_elev_deg(dt + timedelta(hours=7))))) for dt, _ in summer_check], [v for _, v in summer_check])
    corr_mdt = pearson([max(0.0, math.sin(math.radians(solar_elev_deg(dt + timedelta(hours=6))))) for dt, _ in summer_check], [v for _, v in summer_check])

    # 3. Fetch Open-Meteo Previous Runs gfs_seamless (2024-01-01 -> 2025-04-30)
    params = {
        "latitude": f"{LAT:.4f}",
        "longitude": f"{LON:.4f}",
        "start_date": START_DATE,
        "end_date": END_DATE,
        "hourly": ",".join(f"{v}_previous_day1" for v in NWP_VARS),
        "models": NWP_MODEL,
        "wind_speed_unit": "ms",
        "timezone": "UTC",
    }
    nwp_url = "https://previous-runs-api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode(params)
    nwp_raw_path = os.path.join(RAW_NWP_DIR, "pvdaq_9068_gfs_seamless_previous_day1_2024_2025.json")
    if os.path.exists(nwp_raw_path):
        raw_nwp_bytes = open(nwp_raw_path, "rb").read()
        nwp_fetch_mode = "reused_cached_raw"
    else:
        raw_nwp_bytes = urllib.request.urlopen(urllib.request.Request(nwp_url, headers={"User-Agent": "GridLens-Stage2E/1.0"}), timeout=90).read()
        with open(nwp_raw_path, "wb") as f:
            f.write(raw_nwp_bytes)
        nwp_fetch_mode = "fetched_https"

    nwp_payload = json.loads(raw_nwp_bytes.decode("utf-8"))
    hourly = nwp_payload.get("hourly", {})
    times = hourly.get("time", [])

    nwp_rows = 0
    nwp_var_cov = {}
    for v in NWP_VARS:
        arr = hourly.get(f"{v}_previous_day1", [])
        nn = [x for x in arr if x is not None]
        nwp_var_cov[f"{v}_previous_day1"] = {"nonNull": len(nn), "total": len(times), "coveragePct": round(len(nn) / len(times) * 100, 2) if times else 0.0}

    with open(OUT_NWP, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["site_id", "model", "source", "issued_at", "valid_at", "lead_hours", "ghi_wm2", "ghi_instant_wm2", "dni_instant_wm2", "dhi_instant_wm2", "ambient_temp_c", "cloud_cover_pct", "wind_speed_10m_ms"])
        for i, t in enumerate(times):
            vals = [hourly.get(f"{v}_previous_day1", [None] * len(times))[i] for v in NWP_VARS]
            if all(x is None for x in vals):
                continue
            dt_v = datetime.strptime(t, "%Y-%m-%dT%H:%M").replace(tzinfo=timezone.utc)
            w.writerow([
                SITE_ID, NWP_MODEL, "archived_nwp_open_meteo_previous_runs_stage2e",
                (dt_v - timedelta(hours=24)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                dt_v.strftime("%Y-%m-%dT%H:%M:%SZ"),
                24,
                *["" if x is None else f"{float(x):.2f}" for x in vals],
            ])
            nwp_rows += 1

    # 4. Write derived hourly PVDAQ 9068 CSV (min 10 of 12 valid 5-min samples)
    all_hrs = sorted(set(meter_by_hr.keys()) | set(irr_by_hr.keys()))
    complete_m = 0
    complete_both = 0
    with open(OUT_HOURLY, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["ts", "power_kw", "poa_irradiance_wm2", "meter_samples", "irr_samples", "is_complete_hour", "has_irradiance", "quality_flags"])
        for hk in all_hrs:
            ms = meter_by_hr.get(hk, [])
            ir = irr_by_hr.get(hk, [])
            flags = []
            m_ok = len(ms) >= 10
            i_ok = len(ir) >= 10
            if not m_ok:
                flags.append(f"incomplete_meter_{len(ms)}of12")
            if not i_ok:
                flags.append(f"incomplete_irr_{len(ir)}of12")
            p_kw = sum(ms) / len(ms) if m_ok else None
            if p_kw is not None and p_kw < 0:
                flags.append("negative_parasitic_power_preserved")
            poa = sum(ir) / len(ir) if i_ok else None
            if m_ok:
                complete_m += 1
            if m_ok and i_ok:
                complete_both += 1
            w.writerow([
                hk,
                "" if p_kw is None else f"{p_kw:.3f}",
                "" if poa is None else f"{poa:.2f}",
                len(ms),
                len(ir),
                "1" if m_ok else "0",
                "1" if i_ok else "0",
                ";".join(flags) if flags else "valid",
            ])

    manifest = {
        "benchmarkId": "pvdaq_9068_2024_2025",
        "phase": "6D-Stage2E",
        "datasetName": "NREL PVDAQ Public Datasets — 2023 Solar Data Prize (System 9068, 2024-01 to 2025-04)",
        "doi": "10.25984/1846021",
        "license": "CC-BY-4.0",
        "publisher": "NREL / Open Energy Data Initiative (OEDI)",
        "sourceBaseUrl": "https://oedi-data-lake.s3.amazonaws.com/pvdaq/2023-solar-data-prize/9068_OEDI",
        "site": {
            "systemId": 9068,
            "publicName": "SR_CO",
            "location": "Kersey, CO, USA",
            "latitude": LAT,
            "longitude": LON,
            "elevationM": 1407.0,
            "climateType": "Bsk (cold semi-arid continental)",
            "dcCapacityKw": 4738.0,
            "nominalAcCapacityKw": 3820.0,
            "mountType": "single-axis tracker (tracking='t', axis azimuth=180° N-S)",
        },
        "timezoneVerification": {
            "metadataTimezoneCode": 7,
            "appliedOffset": "fixed UTC-7 (MST year-round, zero DST)",
            "summerJuneJulyCorrWithSinElev_MST_UTCm7": corr_mst,
            "summerJuneJulyCorrWithSinElev_MDT_UTCm6": corr_mdt,
            "verifiedNote": "MST (UTC-7) matches summer solar geometry if corr_MST >= corr_MDT; check explicitly before trusting alignment.",
        },
        "sourceFiles": {
            fn: {"bytes": os.path.getsize(os.path.join(RAW_PV_DIR, fn)), "sha256": sha256_file(os.path.join(RAW_PV_DIR, fn))}
            for fn in [META_FILE, AC_POWER_FILE, IRR_FILE]
        },
        "rejectedSourceChannelNote": "9068_meter_data_20240101_20250430.csv (meter_150150) was audited and rejected due to missing Mar 2024, register spikes to 14,835 kW at POA=0 (Aug-Sep 2024), and sign-inverted readings to -728 kW (Oct-Dec 2024). Summed inverter AC output (inv_150143 + inv_150144) is clean across all 16 months.",
        "nwpProvenance": {
            "provider": "Open-Meteo Previous Runs API (previous_day1, nominal 24h lead)",
            "model": NWP_MODEL,
            "fetchMode": nwp_fetch_mode,
            "requestUrl": nwp_url,
            "rawFile": os.path.relpath(nwp_raw_path, REPO_ROOT).replace("\\", "/"),
            "rawBytes": len(raw_nwp_bytes),
            "rawSha256": hashlib.sha256(raw_nwp_bytes).hexdigest(),
            "license": "CC-BY-4.0 (Open-Meteo free tier is non-commercial)",
            "variableCoverage": nwp_var_cov,
            "nonNullRowsWritten": nwp_rows,
        },
        "rawStatistics": {"meter": meter_stats, "irradiance": irr_stats},
        "hourlySummary": {
            "totalHours": len(all_hrs),
            "firstTsUtc": all_hrs[0] if all_hrs else None,
            "lastTsUtc": all_hrs[-1] if all_hrs else None,
            "completeMeterHours": complete_m,
            "completeMeterAndIrrHours": complete_both,
            "completeCoveragePct": round(complete_m / len(all_hrs) * 100, 2) if all_hrs else 0.0,
            "minValid5MinSamples": 10,
            "expected5MinSamples": 12,
        },
        "derivedFiles": {
            "hourlyCsv": {"path": os.path.relpath(OUT_HOURLY, REPO_ROOT).replace("\\", "/"), "bytes": os.path.getsize(OUT_HOURLY), "sha256": sha256_file(OUT_HOURLY)},
            "nwpGfsCsv": {"path": os.path.relpath(OUT_NWP, REPO_ROOT).replace("\\", "/"), "bytes": os.path.getsize(OUT_NWP), "sha256": sha256_file(OUT_NWP)},
        },
    }
    with open(OUT_MANIFEST, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)

    print(json.dumps({
        "timezoneVerification": manifest["timezoneVerification"],
        "hourlySummary": manifest["hourlySummary"],
        "meterStats": meter_stats,
        "irrStats": irr_stats,
        "nwpRows": nwp_rows,
        "nwpCov": nwp_var_cov,
    }, indent=2))


if __name__ == "__main__":
    main()
