#!/usr/bin/env python3
"""
Reproducible fetcher & preprocessor for Phase 6D instantaneous archived NWP
irradiance variables aligned to NREL PVDAQ System 2107 (Arbuckle, CA).

Preserves ALL Phase 6A raw files under data/raw/nwp_open_meteo/ byte-for-byte.
Stores new raw downloads separately under data/raw/nwp_open_meteo/phase6d/ (git-ignored).

API Product:
  Open-Meteo Previous Runs API (https://previous-runs-api.open-meteo.com/v1/forecast)

Variables fetched (all instantaneous at the valid timestamp, nominal 24h lead):
  - direct_normal_irradiance_instant_previous_day1 (W/m²)
  - diffuse_radiation_instant_previous_day1 (W/m²)
  - global_tilted_irradiance_instant_previous_day1 (W/m², tilt=25°, azimuth=0° South in Open-Meteo convention)

Important:
  - Open-Meteo `azimuth=0` corresponds to due South (180° in standard clockwise-from-North convention).
  - `global_tilted_irradiance_instant_previous_day1` is strictly an INDEPENDENT cross-check
    against solarPhysics.js transposed POA — never used as an input to compute our POA estimate.
  - Missing values remain empty (never fabricated or replaced with hourly means).
  - Weather data attribution: CC BY 4.0 (Open-Meteo & upstream NOAA/DWD/ECMWF).
    Free Open-Meteo endpoints are strictly non-commercial.
"""

from __future__ import annotations

import csv
import hashlib
import json
import os
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
RAW_DIR = os.path.join(REPO_ROOT, "data", "raw", "nwp_open_meteo", "phase6d")
OUT_DIR = os.path.join(REPO_ROOT, "data", "benchmarks")

OUT_CSV = os.path.join(OUT_DIR, "pvdaq_2107_2024_nwp_phase6d_instant.csv")
OUT_MANIFEST = os.path.join(OUT_DIR, "pvdaq_2107_2024_nwp_phase6d_manifest.json")

SITE_ID = "pvdaq_2107"
LAT = 38.996306
LON = -122.134111
TILT_DEG = 25
OPEN_METEO_AZIMUTH_DEG = 0   # Open-Meteo convention: 0 = South (= 180° clockwise from North)
STANDARD_AZIMUTH_DEG = 180   # Standard convention: 0=N, 90=E, 180=S, 270=W
START_DATE = "2024-01-01"
END_DATE = "2024-11-02"

BASE_VARS = [
    "direct_normal_irradiance_instant",
    "diffuse_radiation_instant",
    "global_tilted_irradiance_instant",
]

MODELS = [
    {"id": "gfs_seamless", "upstream": "NOAA NCEP GFS Seamless"},
    {"id": "icon_seamless", "upstream": "DWD ICON Seamless"},
    {"id": "ecmwf_ifs025", "upstream": "ECMWF IFS 0.25°"},
]


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def fetch_bytes(url: str, timeout: int = 60) -> bytes:
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/json",
            "User-Agent": "GridLens-Phase6D-Research/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        if resp.status != 200:
            raise RuntimeError(f"Unexpected HTTP {resp.status} for {url}")
        return resp.read()


def fmt_opt(val: float | int | None, digits: int = 2) -> str:
    if val is None:
        return ""
    return f"{float(val):.{digits}f}"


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
            "tilt": str(TILT_DEG),
            "azimuth": str(OPEN_METEO_AZIMUTH_DEG),
            "timezone": "UTC",
        }
        url = "https://previous-runs-api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode(params)
        raw_path = os.path.join(RAW_DIR, f"pvdaq_2107_{model_id}_instant_previous_day1_2024.json")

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
            missing_cnt = len(times) - len(nn_idx)
            var_coverage[key] = {
                "nonNull": len(nn_idx),
                "missing": missing_cnt,
                "total": len(times),
                "coveragePct": round((len(nn_idx) / len(times)) * 100, 2) if times else 0.0,
                "firstValidAt": f"{times[nn_idx[0]]}:00Z" if nn_idx else None,
                "lastValidAt": f"{times[nn_idx[-1]]}:00Z" if nn_idx else None,
            }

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

    fieldnames = [
        "site_id",
        "model",
        "source",
        "issued_at",
        "valid_at",
        "lead_hours",
        "dni_instant_wm2",
        "dhi_instant_wm2",
        "gti_instant_wm2",
    ]
    rows_written = 0
    rows_by_model: dict[str, int] = {}
    all_three_complete_by_model: dict[str, int] = {}

    with open(OUT_CSV, "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fieldnames)
        w.writeheader()
        for m in MODELS:
            model_id = m["id"]
            cnt = 0
            comp = 0
            for valid_at in sorted(parsed_by_model[model_id].keys()):
                rec = parsed_by_model[model_id][valid_at]
                if all(rec[v] is None for v in BASE_VARS):
                    continue
                if all(rec[v] is not None for v in BASE_VARS):
                    comp += 1
                w.writerow({
                    "site_id": SITE_ID,
                    "model": model_id,
                    "source": "archived_nwp_open_meteo_previous_runs_phase6d_instant",
                    "issued_at": rec["issued_at"],
                    "valid_at": rec["valid_at"],
                    "lead_hours": rec["lead_hours"],
                    "dni_instant_wm2": fmt_opt(rec["direct_normal_irradiance_instant"], 2),
                    "dhi_instant_wm2": fmt_opt(rec["diffuse_radiation_instant"], 2),
                    "gti_instant_wm2": fmt_opt(rec["global_tilted_irradiance_instant"], 2),
                })
                rows_written += 1
                cnt += 1
            rows_by_model[model_id] = cnt
            all_three_complete_by_model[model_id] = comp

    with open(OUT_CSV, "rb") as f:
        derived_bytes = f.read()

    manifest = {
        "benchmarkId": "pvdaq_2107_2024_nwp_phase6d_instant",
        "phase": "6D-Stage2B",
        "siteId": SITE_ID,
        "coordinates": {"latitude": LAT, "longitude": LON, "location": "Arbuckle, CA, USA"},
        "planeOfArrayGeometry": {
            "tiltDeg": TILT_DEG,
            "openMeteoAzimuthDeg": OPEN_METEO_AZIMUTH_DEG,
            "openMeteoAzimuthConvention": "0° = South, -90° = East, +90° = West",
            "standardAzimuthDeg": STANDARD_AZIMUTH_DEG,
            "standardAzimuthConvention": "0° = North, 90° = East, 180° = South, 270° = West",
        },
        "retrievedAtUtc": retrieved_at,
        "sourceApi": "https://previous-runs-api.open-meteo.com/v1/forecast",
        "timestampConvention": "All three variables use `*_instant_previous_day1`: instantaneous irradiance valid exactly at `valid_at` UTC from nominal 24h-prior run (`issued_at = valid_at - 24h`). Zero silent shifting or substitution of hourly means.",
        "gtiRole": "global_tilted_irradiance_instant_previous_day1 is strictly an independent cross-check against solarPhysics.js transposed POA — never fed as input to calculate the same POA estimate.",
        "phase6aRawFilesModified": False,
        "licensingAndAttribution": {
            "weatherDataLicense": "CC-BY-4.0",
            "weatherDataAttribution": "Weather data by Open-Meteo.com (https://open-meteo.com/), aggregating NOAA NCEP GFS, DWD ICON, and ECMWF IFS.",
            "apiServiceTerms": "Non-commercial free tier; commercial use requires paid Open-Meteo subscription or AGPLv3 self-host.",
        },
        "models": model_summaries,
        "derivedFile": {
            "path": os.path.relpath(OUT_CSV, REPO_ROOT).replace("\\", "/"),
            "bytes": len(derived_bytes),
            "sha256": sha256_bytes(derived_bytes),
            "totalNonNullRows": rows_written,
            "rowsByModel": rows_by_model,
            "allThreeVarsCompleteRowsByModel": all_three_complete_by_model,
        },
    }

    with open(OUT_MANIFEST, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)

    print(json.dumps({
        "derivedFile": manifest["derivedFile"],
        "models": {
            k: {
                "sha256": v["rawSha256"][:16] + "...",
                "bytes": v["rawBytes"],
                "grid": (v["gridLatitude"], v["gridLongitude"]),
                "units": v["hourlyUnits"],
                "coverage": {vk: (vv["nonNull"], vv["missing"], vv["coveragePct"], vv["firstValidAt"], vv["lastValidAt"]) for vk, vv in v["variableCoverage"].items()},
            }
            for k, v in model_summaries.items()
        },
    }, indent=2))


if __name__ == "__main__":
    main()
