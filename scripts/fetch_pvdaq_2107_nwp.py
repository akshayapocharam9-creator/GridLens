#!/usr/bin/env python3
"""
Reproducible fetcher & preprocessor for archived NWP forecasts aligned to
NREL PVDAQ System 2107 (Arbuckle, CA, 38.996306 N, -122.134111 W, 2024).

API Product Selected:
  Open-Meteo Previous Runs API (https://previous-runs-api.open-meteo.com/v1/forecast)
  - Exposes fixed daily lead-time offsets (`*_previous_day1` ~= 24h ahead) from archived runs.
  - Historical Forecast API stitches earliest 0-3/6h hours (not day-ahead lead time).
  - Single Runs API returned HTTP 400 ("model run is not available") for 2024 runs.

Licensing & Attribution:
  - Weather data attribution: CC BY 4.0 (Open-Meteo & upstream meteorological centers:
    NOAA NCEP GFS, DWD ICON, ECMWF IFS).
  - Open-Meteo free API endpoint is for NON-COMMERCIAL use only (rate limits apply).
    Commercial deployment requires a paid Open-Meteo subscription (`customer-api.open-meteo.com`)
    or self-hosting the AGPLv3 Open-Meteo server.

Raw files (git-ignored under data/raw/nwp_open_meteo/) are preserved unchanged with SHA-256 checksums.
Derived files committed under data/benchmarks/:
  - pvdaq_2107_2024_nwp_hourly.csv (strictly non-null forecast rows, missing left empty)
  - pvdaq_2107_2024_nwp_manifest.json (provenance, checksums, coverage, alignment diagnostics)

Important alignment note:
  - Open-Meteo `shortwave_radiation` is the preceding-hour mean (hour-ending convention).
  - Open-Meteo `shortwave_radiation_instant` is instantaneous at the timestamp.
  - `pvdaq_2107_2024_hourly.csv` uses hour-beginning buckets `[t, t+1h)`.
  - This script preserves Open-Meteo's EXACT `valid_at` timestamps untouched (zero silent shifting)
    and logs the empirical lag correlation (-1h, 0h, +1h) vs observed POA irradiance so downstream
    evaluation explicitly accounts for the hour-ending convention.
"""

from __future__ import annotations

import csv
import hashlib
import json
import math
import os
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
RAW_DIR = os.path.join(REPO_ROOT, "data", "raw", "nwp_open_meteo")
OUT_DIR = os.path.join(REPO_ROOT, "data", "benchmarks")
PVDAQ_CSV = os.path.join(OUT_DIR, "pvdaq_2107_2024_hourly.csv")

OUT_CSV = os.path.join(OUT_DIR, "pvdaq_2107_2024_nwp_hourly.csv")
OUT_MANIFEST = os.path.join(OUT_DIR, "pvdaq_2107_2024_nwp_manifest.json")

SITE_ID = "pvdaq_2107"
LAT = 38.996306
LON = -122.134111
START_DATE = "2024-01-01"
END_DATE = "2024-11-02"

BASE_VARS = [
    "shortwave_radiation",
    "shortwave_radiation_instant",
    "direct_normal_irradiance",
    "diffuse_radiation",
    "temperature_2m",
    "cloud_cover",
    "wind_speed_10m",
    "relative_humidity_2m",
    "precipitation",
]

# Primary operational-archive NWP model plus two independent secondary models for provenance comparison
MODELS = [
    {"id": "gfs_seamless", "role": "primary", "upstream": "NOAA NCEP GFS Seamless"},
    {"id": "icon_seamless", "role": "secondary_comparison", "upstream": "DWD ICON Seamless"},
    {"id": "ecmwf_ifs025", "role": "secondary_comparison", "upstream": "ECMWF IFS 0.25°"},
]


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def fetch_bytes(url: str, timeout: int = 45) -> bytes:
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/json",
            "User-Agent": "GridLens-Phase6A-Research/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        if resp.status != 200:
            raise RuntimeError(f"Unexpected HTTP {resp.status} for {url}")
        return resp.read()


def pearson_corr(xs: list[float], ys: list[float]) -> float | None:
    n = len(xs)
    if n < 30:
        return None
    mx = sum(xs) / n
    my = sum(ys) / n
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    dx = math.sqrt(sum((x - mx) ** 2 for x in xs))
    dy = math.sqrt(sum((y - my) ** 2 for y in ys))
    if dx == 0 or dy == 0:
        return None
    return round(num / (dx * dy), 5)


def mae(xs: list[float], ys: list[float]) -> float | None:
    if not xs:
        return None
    return round(sum(abs(x - y) for x, y in zip(xs, ys)) / len(xs), 3)


def fmt_opt(val: float | int | None, digits: int = 3) -> str:
    if val is None:
        return ""
    if isinstance(val, int):
        return str(val)
    return f"{val:.{digits}f}"


def parse_iso_utc(s: str) -> datetime:
    return datetime.strptime(s, "%Y-%m-%dT%H:%M").replace(tzinfo=timezone.utc)


def main() -> None:
    os.makedirs(RAW_DIR, exist_ok=True)
    os.makedirs(OUT_DIR, exist_ok=True)

    retrieved_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    hourly_params = [f"{v}_previous_day1" for v in BASE_VARS]

    model_summaries: dict[str, dict] = {}
    parsed_by_model: dict[str, dict[str, dict]] = {}

    for m in MODELS:
        model_id = m["id"]
        params = {
            "latitude": f"{LAT:.6f}",
            "longitude": f"{LON:.6f}",
            "start_date": START_DATE,
            "end_date": END_DATE,
            "hourly": ",".join(hourly_params),
            "models": model_id,
            "wind_speed_unit": "ms",
            "timezone": "UTC",
        }
        url = "https://previous-runs-api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode(params)
        raw_path = os.path.join(RAW_DIR, f"pvdaq_2107_{model_id}_previous_day1_2024.json")

        # Always re-fetch only if missing (preserves archived snapshot checksum deterministically)
        if os.path.exists(raw_path):
            with open(raw_path, "rb") as f:
                raw_bytes = f.read()
            fetch_mode = "reused_cached_raw"
        else:
            raw_bytes = fetch_bytes(url)
            with open(raw_path, "wb") as f:
                f.write(raw_bytes)
            fetch_mode = "fetched_https"

        payload = json.loads(raw_bytes.decode("utf-8"))
        hourly = payload.get("hourly", {})
        times = hourly.get("time", [])

        var_coverage: dict[str, dict] = {}
        for v in BASE_VARS:
            key = f"{v}_previous_day1"
            arr = hourly.get(key, [])
            nn_idx = [i for i, val in enumerate(arr) if val is not None]
            var_coverage[key] = {
                "nonNull": len(nn_idx),
                "total": len(times),
                "coveragePct": round((len(nn_idx) / len(times)) * 100, 2) if times else 0.0,
                "firstValidAt": f"{times[nn_idx[0]]}:00Z" if nn_idx else None,
                "lastValidAt": f"{times[nn_idx[-1]]}:00Z" if nn_idx else None,
            }

        # Index rows by exact valid_at ISO string (YYYY-MM-DDTHH:MM:00Z)
        idx_map: dict[str, dict] = {}
        for i, t in enumerate(times):
            dt_valid = parse_iso_utc(t)
            valid_iso = dt_valid.strftime("%Y-%m-%dT%H:%M:%SZ")
            rec = {
                "valid_at": valid_iso,
                "issued_at": (dt_valid - timedelta(hours=24)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "lead_hours": 24,
            }
            for v in BASE_VARS:
                arr = hourly.get(f"{v}_previous_day1", [])
                rec[v] = arr[i] if i < len(arr) else None
            idx_map[valid_iso] = rec
        parsed_by_model[model_id] = idx_map

        model_summaries[model_id] = {
            "role": m["role"],
            "upstreamCenter": m["upstream"],
            "fetchMode": fetch_mode,
            "requestUrl": url,
            "rawFile": os.path.relpath(raw_path, REPO_ROOT).replace("\\", "/"),
            "rawBytes": len(raw_bytes),
            "rawSha256": sha256_bytes(raw_bytes),
            "gridLatitude": payload.get("latitude"),
            "gridLongitude": payload.get("longitude"),
            "gridElevationM": payload.get("elevation"),
            "hourlyUnits": payload.get("hourly_units", {}),
            "totalReturnedHours": len(times),
            "variableCoverage": var_coverage,
        }

    # Check empirical lag alignment against PVDAQ 2107 observed POA irradiance (daylight hours POA > 10 W/m2)
    pv_poa: dict[str, float] = {}
    with open(PVDAQ_CSV, "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if r.get("has_irradiance") == "1" and r.get("poa_irradiance_wm2"):
                pv_poa[r["ts"]] = float(r["poa_irradiance_wm2"])

    primary_map = parsed_by_model["gfs_seamless"]
    alignment_diag: dict[str, dict] = {}
    for var_name in ["shortwave_radiation", "shortwave_radiation_instant"]:
        for shift_h in [-1, 0, 1]:
            xs, ys = [], []
            for ts_str, poa in pv_poa.items():
                dt = datetime.strptime(ts_str, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
                nwp_key = (dt + timedelta(hours=shift_h)).strftime("%Y-%m-%dT%H:%M:%SZ")
                nwp_rec = primary_map.get(nwp_key)
                if nwp_rec is None or nwp_rec[var_name] is None:
                    continue
                if poa > 10.0 or nwp_rec[var_name] > 10.0:
                    xs.append(poa)
                    ys.append(float(nwp_rec[var_name]))
            alignment_diag[f"{var_name}_shift_{shift_h:+d}h"] = {
                "samples": len(xs),
                "pearsonR": pearson_corr(xs, ys),
                "maeWm2": mae(xs, ys),
            }

    # Write combined derived hourly CSV containing all models as separate explicit rows (never mixing!)
    fieldnames = [
        "site_id",
        "model",
        "source",
        "issued_at",
        "valid_at",
        "lead_hours",
        "ghi_wm2",
        "ghi_instant_wm2",
        "dni_wm2",
        "dhi_wm2",
        "ambient_temp_c",
        "cloud_cover_pct",
        "wind_speed_10m_ms",
        "relative_humidity_pct",
        "precipitation_mm",
    ]
    rows_written = 0
    rows_by_model: dict[str, int] = {}
    with open(OUT_CSV, "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fieldnames)
        w.writeheader()
        for m in MODELS:
            model_id = m["id"]
            cnt = 0
            for valid_at in sorted(parsed_by_model[model_id].keys()):
                rec = parsed_by_model[model_id][valid_at]
                # Only omit rows where ALL forecast variables are null (pre-archive period)
                if all(rec[v] is None for v in BASE_VARS):
                    continue
                w.writerow({
                    "site_id": SITE_ID,
                    "model": model_id,
                    "source": "archived_nwp_open_meteo_previous_runs",
                    "issued_at": rec["issued_at"],
                    "valid_at": rec["valid_at"],
                    "lead_hours": rec["lead_hours"],
                    "ghi_wm2": fmt_opt(rec["shortwave_radiation"], 2),
                    "ghi_instant_wm2": fmt_opt(rec["shortwave_radiation_instant"], 2),
                    "dni_wm2": fmt_opt(rec["direct_normal_irradiance"], 2),
                    "dhi_wm2": fmt_opt(rec["diffuse_radiation"], 2),
                    "ambient_temp_c": fmt_opt(rec["temperature_2m"], 2),
                    "cloud_cover_pct": fmt_opt(rec["cloud_cover"], 1),
                    "wind_speed_10m_ms": fmt_opt(rec["wind_speed_10m"], 2),
                    "relative_humidity_pct": fmt_opt(rec["relative_humidity_2m"], 1),
                    "precipitation_mm": fmt_opt(rec["precipitation"], 2),
                })
                rows_written += 1
                cnt += 1
            rows_by_model[model_id] = cnt

    with open(OUT_CSV, "rb") as f:
        derived_bytes = f.read()

    manifest = {
        "benchmarkId": "pvdaq_2107_2024_nwp_open_meteo",
        "siteId": SITE_ID,
        "coordinates": {"latitude": LAT, "longitude": LON, "location": "Arbuckle, CA, USA"},
        "retrievedAtUtc": retrieved_at,
        "apiComparison": {
            "selectedProduct": "Open-Meteo Previous Runs API",
            "selectedEndpoint": "https://previous-runs-api.open-meteo.com/v1/forecast",
            "reason": "Only free archived endpoint returning contiguous ~24h lead-time (`*_previous_day1`) solar & weather forecasts across most of 2024 (from 2024-01-19T12:00Z onwards).",
            "alternativesEvaluated": {
                "historical_forecast_api": "Stitches earliest 0-3/6h hours of successive runs into a continuous series; does NOT preserve true day-ahead (~24h) lead time.",
                "single_runs_api": "Returned HTTP 400 ('The requested model run is not available') for all probed 2024 runs (2024-01-10, 2024-03-15, 2024-06-15).",
            },
        },
        "issuedAtConvention": {
            "leadHours": 24,
            "precision": "nominal_day_offset_24h",
            "note": "Previous Runs API exposes fixed daily offset cohorts (`_previous_day1` ~= 24h lead) rather than exact synoptic cycle init times (00Z/06Z/12Z/18Z). `issued_at` is stored nominally as `valid_at - 24h`.",
        },
        "timestampConvention": {
            "openMeteoRadiation": "preceding-hour mean (hour-ending) for `shortwave_radiation`, instantaneous for `shortwave_radiation_instant`.",
            "pvdaqHourlyCsv": "hour-beginning bucket `[t, t+1h)` labeled `t`.",
            "rawValuesModified": False,
            "alignmentDiagnosticsGfsVsPvdaqPoa": alignment_diag,
        },
        "licensingAndAttribution": {
            "weatherDataLicense": "CC-BY-4.0",
            "weatherDataAttribution": "Weather data by Open-Meteo.com (https://open-meteo.com/), aggregating NOAA NCEP GFS, DWD ICON, and ECMWF IFS outputs.",
            "apiServiceTerms": "Open-Meteo free API endpoints (`previous-runs-api.open-meteo.com`, `api.open-meteo.com`) are strictly for NON-COMMERCIAL use with daily call limits.",
            "commercialRequirement": "Commercial use requires a paid Open-Meteo subscription (`customer-api.open-meteo.com`) or self-hosting the AGPLv3 Open-Meteo server.",
            "redistributionNote": "Raw API JSON files are git-ignored under `data/raw/nwp_open_meteo/`. Compact derived benchmark CSV is retained under CC BY 4.0 attribution.",
        },
        "models": model_summaries,
        "derivedFile": {
            "path": os.path.relpath(OUT_CSV, REPO_ROOT).replace("\\", "/"),
            "bytes": len(derived_bytes),
            "sha256": sha256_bytes(derived_bytes),
            "totalNonNullRows": rows_written,
            "rowsByModel": rows_by_model,
        },
    }

    with open(OUT_MANIFEST, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)

    print(json.dumps({
        "derivedCsv": manifest["derivedFile"],
        "models": {k: {"rows": rows_by_model[k], "sha256": v["rawSha256"][:16] + "...", "grid": (v["gridLatitude"], v["gridLongitude"]), "first": v["variableCoverage"]["shortwave_radiation_previous_day1"]["firstValidAt"], "last": v["variableCoverage"]["shortwave_radiation_previous_day1"]["lastValidAt"]} for k, v in model_summaries.items()},
        "alignmentDiagnosticsGfsVsPvdaqPoa": alignment_diag,
    }, indent=2))


if __name__ == "__main__":
    main()
