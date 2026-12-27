#!/usr/bin/env python3
"""
Reproducible preparation script for NREL PVDAQ System 2107 (Farm Solar Array, 2024 slice).

Explicitly distinct from NIST Roof Array (DOI 10.18434/M3S67G):
  - `pvdata.nist.gov` exposes no unauthenticated static CSV endpoints.
  - `NIST_Roof_1` (PVDAQ system 4903) exists on OEDI S3 as ~1,400 daily 1-min CSVs (~1.13 MB/day).
  - System 2107 (2024) offers compact single-file CSVs (3.83 MB total) with CC-BY-4.0 metadata.

Reads untouched raw files from data/raw/pvdaq_2107/ and produces:
  - data/benchmarks/pvdaq_2107_2024_hourly.csv
  - data/benchmarks/pvdaq_2107_2024_manifest.json

Exact unit conversions (verified from 2107_system_metadata.json):
  - AC Power (`meter_revenue_grade_ac_output_meter_149578`): kW (no conversion)
  - POA Irradiance (`poa_irradiance_o_149574`): W/m² (no conversion)
  - Ambient Temp (`ambient_temperature_o_149575`): °F -> °C via (F - 32) * 5/9
  - Wind Speed (`wind_speed_o_149576`): mph -> m/s via mph * 0.44704
  - Wind Direction (`wind_direction_o_149577`): degrees (no conversion)

Timezone conversion:
  - Source `measured_on` timestamps are local `PST8PDT` (verified by June peak POA at 13:00 PDT).
  - Converted to UTC using exact US DST rules (second Sunday of March 02:00 -> first Sunday of Nov 02:00).
"""

from __future__ import annotations

import csv
import hashlib
import json
import os
from collections import defaultdict
from datetime import datetime, timedelta, timezone

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
RAW_DIR = os.path.join(REPO_ROOT, "data", "raw", "pvdaq_2107")
OUT_DIR = os.path.join(REPO_ROOT, "data", "benchmarks")

META_JSON = os.path.join(RAW_DIR, "2107_system_metadata.json")
METER_CSV = os.path.join(RAW_DIR, "2107_meter_15m_data_2024.csv")
IRR_CSV = os.path.join(RAW_DIR, "2107_irradiance_data_2024.csv")
ENV_CSV = os.path.join(RAW_DIR, "2107_environment_data_2024.csv")

OUT_CSV = os.path.join(OUT_DIR, "pvdaq_2107_2024_hourly.csv")
OUT_MANIFEST = os.path.join(OUT_DIR, "pvdaq_2107_2024_manifest.json")

RATED_DC_KW = 893.0
MIN_VALID_METER_SAMPLES = 3   # >= 3 of 4 15-min intervals
EXPECTED_METER_SAMPLES = 4
MIN_VALID_IRR_SAMPLES = 6     # >= 6 of 12 5-min intervals (when irradiance file covers hour)


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_float(raw: str | None) -> float | None:
    if raw is None:
        return None
    s = raw.strip()
    if not s or s.lower() == "nan":
        return None
    try:
        return float(s)
    except ValueError:
        return None


def pst_pdt_to_utc(naive_str: str) -> datetime:
    """Convert naive PST8PDT (America/Los_Angeles) timestamp for 2024 to UTC without tzdata dep."""
    dt = datetime.strptime(naive_str.strip(), "%Y-%m-%d %H:%M:%S")
    # 2024 US DST: starts 2024-03-10 02:00 PST (UTC-8 -> UTC-7), ends 2024-11-03 02:00 PDT (UTC-7 -> UTC-8)
    dst_start = datetime(2024, 3, 10, 2, 0, 0)
    dst_end = datetime(2024, 11, 3, 2, 0, 0)
    offset_hours = -7 if (dst_start <= dt < dst_end) else -8
    return (dt - timedelta(hours=offset_hours)).replace(tzinfo=timezone.utc)


def mean_or_none(vals: list[float]) -> float | None:
    return (sum(vals) / len(vals)) if vals else None


def fmt_opt(val: float | None, digits: int = 3) -> str:
    return "" if val is None else f"{val:.{digits}f}"


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    meta = json.load(open(META_JSON, encoding="utf-8"))

    # Anchor UTC hourly grid to the overlapping window where meter + irradiance + env exist (2024-01-01 to 2024-11-01 PST)
    buckets: dict[int, dict] = defaultdict(lambda: {
        "meter_kw": [],
        "poa_wm2": [],
        "amb_c": [],
        "wind_ms": [],
        "poa_ceiling": 0,
        "dup_meter": 0,
    })

    raw_stats = {
        "meter_rows": 0, "meter_missing": 0, "meter_duplicates": 0, "meter_negative": 0,
        "irr_rows": 0, "irr_missing": 0, "irr_duplicates": 0, "irr_at_ceiling_1400": 0,
        "env_rows": 0, "amb_missing": 0, "wind_missing": 0, "env_duplicates": 0,
        "dst_fall_back_note": "2024-11-03 occurs after irradiance end (2024-11-01); 2024-03-10 spring-forward handled cleanly.",
    }

    # 1. Revenue-grade AC power (kW, 15-min)
    seen = set()
    with open(METER_CSV, "r", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            raw_stats["meter_rows"] += 1
            ts_raw = r["measured_on"].strip()
            if ts_raw in seen:
                raw_stats["meter_duplicates"] += 1
                continue
            seen.add(ts_raw)
            ep = int(pst_pdt_to_utc(ts_raw).timestamp())
            h_ep = ep - (ep % 3600)
            v = parse_float(r["meter_revenue_grade_ac_output_meter_149578"])
            if v is None:
                raw_stats["meter_missing"] += 1
                continue
            if v < 0:
                raw_stats["meter_negative"] += 1
            buckets[h_ep]["meter_kw"].append(v)

    # 2. POA Irradiance (W/m², 5-min)
    seen.clear()
    with open(IRR_CSV, "r", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            raw_stats["irr_rows"] += 1
            ts_raw = r["measured_on"].strip()
            if ts_raw in seen:
                raw_stats["irr_duplicates"] += 1
                continue
            seen.add(ts_raw)
            ep = int(pst_pdt_to_utc(ts_raw).timestamp())
            h_ep = ep - (ep % 3600)
            v = parse_float(r["poa_irradiance_o_149574"])
            if v is None:
                raw_stats["irr_missing"] += 1
                continue
            if v >= 1399.9:
                raw_stats["irr_at_ceiling_1400"] += 1
                buckets[h_ep]["poa_ceiling"] += 1
            buckets[h_ep]["poa_wm2"].append(v)

    # 3. Environment (°F -> °C, mph -> m/s)
    seen.clear()
    with open(ENV_CSV, "r", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            raw_stats["env_rows"] += 1
            ts_raw = r["measured_on"].strip()
            if ts_raw in seen:
                raw_stats["env_duplicates"] += 1
                continue
            seen.add(ts_raw)
            ep = int(pst_pdt_to_utc(ts_raw).timestamp())
            h_ep = ep - (ep % 3600)
            amb_f = parse_float(r["ambient_temperature_o_149575"])
            ws_mph = parse_float(r["wind_speed_o_149576"])
            if amb_f is None:
                raw_stats["amb_missing"] += 1
            else:
                buckets[h_ep]["amb_c"].append((amb_f - 32.0) * 5.0 / 9.0)
            if ws_mph is None:
                raw_stats["wind_missing"] += 1
            else:
                buckets[h_ep]["wind_ms"].append(ws_mph * 0.44704)

    # Use overlapping range where irradiance sensor is active (2024-01-01T08:00Z -> 2024-11-02T06:00Z)
    start_ep = int(pst_pdt_to_utc("2024-01-01 00:00:00").timestamp())
    end_ep = int(pst_pdt_to_utc("2024-11-01 23:00:00").timestamp())
    total_hours = (end_ep - start_ep) // 3600 + 1

    complete_meter = 0
    complete_weather = 0
    incomplete_hours = 0
    ceiling_hours = 0

    headers = [
        "ts",
        "power_kw",
        "poa_irradiance_wm2",
        "ambient_temp_c",
        "wind_speed_ms",
        "meter_samples",
        "irr_samples",
        "env_samples",
        "is_complete_hour",
        "has_irradiance",
        "data_quality",
        "quality_flags",
    ]

    with open(OUT_CSV, "w", encoding="utf-8", newline="") as out_f:
        writer = csv.writer(out_f)
        writer.writerow(headers)
        for h in range(total_hours):
            ep = start_ep + h * 3600
            b = buckets[ep]
            ts_iso = datetime.fromtimestamp(ep, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            is_complete = len(b["meter_kw"]) >= MIN_VALID_METER_SAMPLES
            has_irr = len(b["poa_wm2"]) >= MIN_VALID_IRR_SAMPLES

            flags = []
            if is_complete:
                complete_meter += 1
                p_val = mean_or_none(b["meter_kw"])
                if len(b["meter_kw"]) < EXPECTED_METER_SAMPLES:
                    flags.append("partial_meter_3of4")
                quality = "valid"
            else:
                incomplete_hours += 1
                p_val = None
                flags.append("incomplete_hour")
                quality = "incomplete"

            if has_irr:
                irr_val = mean_or_none(b["poa_wm2"])
                if is_complete:
                    complete_weather += 1
                if b["poa_ceiling"] > 0:
                    ceiling_hours += 1
                    flags.append("poa_at_sensor_ceiling")
            else:
                irr_val = None
                flags.append("missing_irradiance")

            amb_val = mean_or_none(b["amb_c"])
            ws_val = mean_or_none(b["wind_ms"])
            if amb_val is None:
                flags.append("missing_ambient_temp")
            if ws_val is None:
                flags.append("missing_wind_speed")

            writer.writerow([
                ts_iso,
                fmt_opt(p_val, 3),
                fmt_opt(irr_val, 2),
                fmt_opt(amb_val, 2),
                fmt_opt(ws_val, 2),
                len(b["meter_kw"]),
                len(b["poa_wm2"]),
                len(b["amb_c"]),
                1 if is_complete else 0,
                1 if has_irr else 0,
                quality,
                "|".join(flags),
            ])

    manifest = {
        "benchmarkId": "pvdaq_2107_2024",
        "track": "solar_asset_level_real",
        "datasetName": "NREL PVDAQ Public Datasets — 2023 Solar Data Prize (System 2107, 2024 Slice)",
        "noteOnNist": "Explicitly distinct from NIST Roof Array (DOI 10.18434/M3S67G). pvdata.nist.gov has no unauthenticated static CSV endpoints; NIST_Roof_1 (PVDAQ 4903) is partitioned into ~1,400 daily 1-min CSVs (~1.13 MB/day). System 2107 provides compact CC-BY-4.0 single-file CSVs with revenue-grade AC power and co-located POA irradiance.",
        "systemMetadata": meta.get("System"),
        "siteMetadata": meta.get("Site"),
        "publisher": "National Renewable Energy Laboratory (NREL) / Open Energy Data Initiative (OEDI)",
        "creators": ["Chris Deline", "Kirsten Perry", "Michael Deceglie"],
        "doi": "10.25984/1846021",
        "sourceBaseUrl": "https://oedi-data-lake.s3.amazonaws.com/pvdaq/2023-solar-data-prize/2107_OEDI",
        "license": "CC-BY-4.0",
        "licenseUrl": "https://creativecommons.org/licenses/by/4.0/",
        "retrievedDate": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "sourceFiles": {
            fn: {
                "bytes": os.path.getsize(os.path.join(RAW_DIR, fn)),
                "sha256": sha256_file(os.path.join(RAW_DIR, fn)),
            }
            for fn in (
                "2107_system_metadata.json",
                "2107_meter_15m_data_2024.csv",
                "2107_irradiance_data_2024.csv",
                "2107_environment_data_2024.csv",
            )
        },
        "derivedFiles": {
            "hourlyCsv": {
                "path": "data/benchmarks/pvdaq_2107_2024_hourly.csv",
                "bytes": os.path.getsize(OUT_CSV),
                "sha256": sha256_file(OUT_CSV),
                "rows": total_hours,
            }
        },
        "sourceTimezone": "PST8PDT (America/Los_Angeles)",
        "outputTimezone": "UTC",
        "unitConversions": {
            "power_kw": "kW (verbatim from metadata metric 149578)",
            "poa_irradiance_wm2": "W/m² (verbatim from metadata metric 149574)",
            "ambient_temp_c": "°F -> °C via (F - 32) * 5/9 (metric 149575)",
            "wind_speed_ms": "mph -> m/s via mph * 0.44704 (metric 149576)",
        },
        "aggregationRules": {
            "minValidMeterSamples": MIN_VALID_METER_SAMPLES,
            "expectedMeterSamples": EXPECTED_METER_SAMPLES,
            "minValidIrradianceSamples": MIN_VALID_IRR_SAMPLES,
            "missingHandling": "Left empty (never substituted with 0 W/m² or constant temperature).",
        },
        "rawStatistics": raw_stats,
        "hourlySummary": {
            "totalHours": total_hours,
            "completeMeterHours": complete_meter,
            "completeMeterAndIrradianceHours": complete_weather,
            "incompleteMeterHours": incomplete_hours,
            "completeCoveragePct": round(100 * complete_meter / total_hours, 2),
            "weatherOverlapCoveragePct": round(100 * complete_weather / total_hours, 2),
            "poaSensorCeilingHours": ceiling_hours,
        },
    }

    with open(OUT_MANIFEST, "w", encoding="utf-8") as mf:
        json.dump(manifest, mf, indent=2)

    print(json.dumps({
        "derivedCsvBytes": os.path.getsize(OUT_CSV),
        "hourlySummary": manifest["hourlySummary"],
        "rawStatistics": raw_stats,
    }, indent=2))


if __name__ == "__main__":
    main()
