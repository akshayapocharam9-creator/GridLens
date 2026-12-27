#!/usr/bin/env python3
"""
Reproducible preparation script for Kelmarsh Wind Farm v4 — Turbine 1 (2017).

Reads untouched raw files from data/raw/kelmarsh/ and produces:
  - data/benchmarks/kelmarsh_wt1_2017_hourly.csv
  - data/benchmarks/kelmarsh_wt1_2017_manifest.json

Preprocessing rules (approved in GridLens Phase 4):
  1. Hourly UTC aggregation requiring >= 5 of 6 valid 10-minute samples for both
     power_kw and wind_speed_ms. Hours with < 5 valid samples are retained in the
     timeline with empty power_kw and flagged `incomplete_hour` (never silently averaged).
  2. Real negative parasitic power (auxiliary standby draw) is PRESERVED and flagged
     `negative_parasitic_power` rather than clamped to zero.
  3. Slight over-rated power transients (2050 < kW <= 2150) are PRESERVED and flagged
     `over_rated_transient`.
  4. Raw 10-min `Energy Export (kWh)` spikes > 360 kWh are flagged in stats; hourly
     power_kw is aggregated directly from `Power (kW)` sensor readings.
  5. Event/stop log (`Status_Kelmarsh_1_...csv`) is overlapped onto hourly UTC buckets
     WITHOUT deleting stop-period measurements so both all-hours and stop-excluded
     evaluations can be reported honestly.
"""

from __future__ import annotations

import csv
import hashlib
import io
import itertools
import json
import os
import zipfile
from collections import defaultdict
from datetime import datetime, timezone

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
RAW_DIR = os.path.join(REPO_ROOT, "data", "raw", "kelmarsh")
OUT_DIR = os.path.join(REPO_ROOT, "data", "benchmarks")

SCADA_ZIP = os.path.join(RAW_DIR, "Kelmarsh_SCADA_2017_3083.zip")
STATIC_CSV = os.path.join(RAW_DIR, "Kelmarsh_WT_static.csv")
MAPPING_CSV = os.path.join(RAW_DIR, "Kelmarsh_WT_dataSignalMapping.csv")

SCADA_MEMBER = "Turbine_Data_Kelmarsh_1_2017-01-01_-_2018-01-01_228.csv"
STATUS_MEMBER = "Status_Kelmarsh_1_2017-01-01_-_2018-01-01_228.csv"

OUT_CSV = os.path.join(OUT_DIR, "kelmarsh_wt1_2017_hourly.csv")
OUT_MANIFEST = os.path.join(OUT_DIR, "kelmarsh_wt1_2017_manifest.json")

RATED_POWER_KW = 2050.0
MIN_VALID_SUBHOURLY = 5
EXPECTED_SUBHOURLY = 6


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def md5_file(path: str) -> str:
    h = hashlib.md5()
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


def parse_utc(ts_str: str) -> datetime:
    return datetime.strptime(ts_str.strip(), "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)


def fmt_opt(val: float | None, digits: int = 3) -> str:
    if val is None:
        return ""
    return f"{val:.{digits}f}"


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    if not os.path.isfile(SCADA_ZIP):
        raise FileNotFoundError(f"Missing raw archive: {SCADA_ZIP}")

    static_meta = None
    with open(STATIC_CSV, "r", encoding="utf-8-sig") as f:
        for row in csv.DictReader(f):
            if row.get("Title", "").strip() == "Kelmarsh 1":
                static_meta = row
                break
    if not static_meta:
        raise ValueError("Kelmarsh 1 not found in Kelmarsh_WT_static.csv")

    with open(MAPPING_CSV, "r", encoding="utf-8-sig") as f:
        mapping_rows = list(csv.DictReader(f))

    # Hourly buckets keyed by ISO UTC hour start (e.g. 2017-01-01T00:00:00Z)
    buckets: dict[int, dict] = {}
    start_epoch = int(datetime(2017, 1, 1, 0, 0, 0, tzinfo=timezone.utc).timestamp())
    for h in range(8760):
        ep = start_epoch + h * 3600
        buckets[ep] = {
            "raw_count": 0,
            "valid_power_wind": 0,
            "power": [],
            "wind": [],
            "density_wind": [],
            "ambient_temp": [],
            "nacelle_temp": [],
            "voltage_l1": [],
            "current_l1": [],
            "freq": [],
            "pf": [],
            "pitch_a": [],
            "rotor_rpm": [],
            "downtime_loss_kwh": 0.0,
            "downtime_loss_valid": 0,
            "neg_power_samples": 0,
            "over_rated_samples": 0,
            "energy_spike_samples": 0,
            "stop_events": 0,
            "warning_events": 0,
            "comm_events": 0,
        }

    raw_stats = {
        "total_10min_rows": 0,
        "duplicate_timestamps": 0,
        "missing_power_or_wind_rows": 0,
        "negative_power_rows": 0,
        "over_rated_transient_rows": 0,
        "extreme_over_rated_rows_gt_2150": 0,
        "energy_export_spike_rows_gt_360kwh": 0,
        "status_events_total": 0,
        "status_events_by_type": defaultdict(int),
    }

    with zipfile.ZipFile(SCADA_ZIP, "r") as zf:
        # 1. Read Turbine 1 SCADA
        with zf.open(SCADA_MEMBER) as f:
            txt = io.TextIOWrapper(f, encoding="utf-8-sig", newline="")
            preamble = []
            first_data = ""
            for line in txt:
                if line.startswith("#"):
                    preamble.append(line.rstrip("\r\n"))
                else:
                    first_data = line
                    break
            header = next(csv.reader([preamble[-1].lstrip("# ").strip()]))

            def find_col(exact: str) -> str:
                for c in header:
                    if c.lower() == exact.lower():
                        return c
                raise KeyError(f"Column not found: {exact}")

            col_ts = header[0]
            col_power = find_col("Power (kW)")
            col_wind = find_col("Wind speed (m/s)")
            col_dwind = find_col("Density adjusted wind speed (m/s)")
            col_amb = find_col("Ambient temperature (converter) (°C)")
            col_nac = find_col("Nacelle ambient temperature (°C)")
            col_v1 = find_col("Voltage L1 / U (V)")
            col_i1 = find_col("Current L1 / U (A)")
            col_freq = find_col("Grid frequency (Hz)")
            col_pf = find_col("Power factor (cosphi)")
            col_pitch = find_col("Blade angle (pitch position) A (°)")
            col_rpm = find_col("Rotor speed (RPM)")
            col_eexp = find_col("Energy Export (kWh)")
            col_dtloss = find_col("Lost Production to Downtime (kWh)")

            hdr_lc = [h.lower() for h in header]
            mapping_matched = sum(
                1 for mr in mapping_rows if (mr.get("Greenbyte Title") or "").strip().lower() in " | ".join(hdr_lc)
            )

            seen_ts = set()
            reader = csv.DictReader(itertools.chain([first_data], txt), fieldnames=header)
            for row in reader:
                raw_stats["total_10min_rows"] += 1
                ts_str = (row.get(col_ts) or "").strip()
                if ts_str in seen_ts:
                    raw_stats["duplicate_timestamps"] += 1
                    continue
                seen_ts.add(ts_str)
                dt = parse_utc(ts_str)
                ep = int(dt.timestamp())
                hour_ep = ep - (ep % 3600)
                b = buckets.get(hour_ep)
                if b is None:
                    continue
                b["raw_count"] += 1

                p = parse_float(row.get(col_power))
                w = parse_float(row.get(col_wind))
                eexp = parse_float(row.get(col_eexp))
                dtloss = parse_float(row.get(col_dtloss))

                if eexp is not None and eexp > 360.0:
                    raw_stats["energy_export_spike_rows_gt_360kwh"] += 1
                    b["energy_spike_samples"] += 1

                if dtloss is not None:
                    b["downtime_loss_kwh"] += dtloss
                    b["downtime_loss_valid"] += 1

                if p is None or w is None:
                    raw_stats["missing_power_or_wind_rows"] += 1
                    continue

                if p < 0:
                    raw_stats["negative_power_rows"] += 1
                    b["neg_power_samples"] += 1
                elif p > 2150.0:
                    raw_stats["extreme_over_rated_rows_gt_2150"] += 1
                elif p > RATED_POWER_KW:
                    raw_stats["over_rated_transient_rows"] += 1
                    b["over_rated_samples"] += 1

                b["valid_power_wind"] += 1
                b["power"].append(p)
                b["wind"].append(w)

                for key, col in (
                    ("density_wind", col_dwind),
                    ("ambient_temp", col_amb),
                    ("nacelle_temp", col_nac),
                    ("voltage_l1", col_v1),
                    ("current_l1", col_i1),
                    ("freq", col_freq),
                    ("pf", col_pf),
                    ("pitch_a", col_pitch),
                    ("rotor_rpm", col_rpm),
                ):
                    v = parse_float(row.get(col))
                    if v is not None:
                        b[key].append(v)

        # 2. Overlap status/event intervals onto hourly UTC buckets
        end_epoch = start_epoch + 8760 * 3600
        with zf.open(STATUS_MEMBER) as f:
            txt = io.TextIOWrapper(f, encoding="utf-8-sig", newline="")
            st_hdr_line = ""
            for line in txt:
                if line.startswith("#"):
                    continue
                st_hdr_line = line
                break
            st_hdr = next(csv.reader([st_hdr_line]))
            for row in csv.DictReader(txt, fieldnames=st_hdr):
                raw_stats["status_events_total"] += 1
                status = (row.get("Status") or "").strip()
                raw_stats["status_events_by_type"][status] += 1
                if status not in ("Stop", "Warning", "Communication"):
                    continue
                try:
                    t0 = max(start_epoch, int(parse_utc(row["Timestamp start"]).timestamp()))
                    t1_raw = (row.get("Timestamp end") or "").strip()
                    t1 = min(end_epoch - 1, int(parse_utc(t1_raw).timestamp())) if t1_raw else t0
                except (KeyError, ValueError):
                    continue
                if t1 < t0:
                    continue
                h0 = t0 - (t0 % 3600)
                h1 = t1 - (t1 % 3600)
                field = "stop_events" if status == "Stop" else ("warning_events" if status == "Warning" else "comm_events")
                for h_ep in range(h0, h1 + 1, 3600):
                    if h_ep in buckets:
                        buckets[h_ep][field] += 1

    # 3. Write clean hourly benchmark CSV
    complete_hours = 0
    incomplete_hours = 0
    neg_hours = 0
    over_rated_hours = 0
    stop_hours = 0
    fault_free_complete_hours = 0

    def mean_or_none(vals: list[float]) -> float | None:
        return (sum(vals) / len(vals)) if vals else None

    out_headers = [
        "ts",
        "power_kw",
        "wind_speed_ms",
        "density_adj_wind_ms",
        "ambient_temp_c",
        "nacelle_temp_c",
        "voltage_l1_v",
        "current_l1_a",
        "frequency_hz",
        "power_factor",
        "pitch_deg",
        "rotor_rpm",
        "downtime_loss_kwh",
        "valid_samples",
        "expected_samples",
        "stop_events",
        "warning_events",
        "comm_events",
        "is_complete_hour",
        "is_stop_hour",
        "data_quality",
        "quality_flags",
    ]

    with open(OUT_CSV, "w", encoding="utf-8", newline="") as out_f:
        writer = csv.writer(out_f)
        writer.writerow(out_headers)
        for h in range(8760):
            ep = start_epoch + h * 3600
            b = buckets[ep]
            ts_iso = datetime.fromtimestamp(ep, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            is_complete = b["valid_power_wind"] >= MIN_VALID_SUBHOURLY
            is_stop = b["stop_events"] > 0

            flags = []
            if is_complete:
                complete_hours += 1
                p_mean = mean_or_none(b["power"])
                w_mean = mean_or_none(b["wind"])
                dw_mean = mean_or_none(b["density_wind"])
                amb_mean = mean_or_none(b["ambient_temp"])
                nac_mean = mean_or_none(b["nacelle_temp"])
                v1_mean = mean_or_none(b["voltage_l1"])
                i1_mean = mean_or_none(b["current_l1"])
                fr_mean = mean_or_none(b["freq"])
                pf_mean = mean_or_none(b["pf"])
                pt_mean = mean_or_none(b["pitch_a"])
                rpm_mean = mean_or_none(b["rotor_rpm"])

                if p_mean is not None and p_mean < 0:
                    neg_hours += 1
                    flags.append("negative_parasitic_power")
                elif b["neg_power_samples"] > 0:
                    flags.append("partial_negative_power")
                if p_mean is not None and p_mean > RATED_POWER_KW:
                    over_rated_hours += 1
                    flags.append("over_rated_transient")
                elif b["over_rated_samples"] > 0:
                    flags.append("partial_over_rated")
                if b["valid_power_wind"] < EXPECTED_SUBHOURLY:
                    flags.append("partial_hour_5of6")
                if is_stop:
                    stop_hours += 1
                    flags.append("stop_event_overlap")
                else:
                    fault_free_complete_hours += 1
                quality = "valid"
            else:
                incomplete_hours += 1
                p_mean = w_mean = dw_mean = amb_mean = nac_mean = None
                v1_mean = i1_mean = fr_mean = pf_mean = pt_mean = rpm_mean = None
                flags.append("incomplete_hour")
                if is_stop:
                    stop_hours += 1
                    flags.append("stop_event_overlap")
                quality = "incomplete"

            if b["energy_spike_samples"] > 0:
                flags.append("raw_energy_export_spike")
            if b["comm_events"] > 0:
                flags.append("comm_event_overlap")

            writer.writerow([
                ts_iso,
                fmt_opt(p_mean, 3),
                fmt_opt(w_mean, 3),
                fmt_opt(dw_mean, 3),
                fmt_opt(amb_mean, 2),
                fmt_opt(nac_mean, 2),
                fmt_opt(v1_mean, 2),
                fmt_opt(i1_mean, 2),
                fmt_opt(fr_mean, 3),
                fmt_opt(pf_mean, 3),
                fmt_opt(pt_mean, 2),
                fmt_opt(rpm_mean, 2),
                fmt_opt(b["downtime_loss_kwh"] if b["downtime_loss_valid"] > 0 else None, 3),
                b["valid_power_wind"],
                EXPECTED_SUBHOURLY,
                b["stop_events"],
                b["warning_events"],
                b["comm_events"],
                1 if is_complete else 0,
                1 if is_stop else 0,
                quality,
                "|".join(flags),
            ])

    manifest = {
        "benchmarkId": "kelmarsh_wt1_2017",
        "track": "wind_asset_level_real",
        "datasetName": "Kelmarsh wind farm data (v4)",
        "turbine": static_meta,
        "publisher": "Charlie Plumley, Roberta Takeuchi (Cubico Sustainable Investments Ltd)",
        "doi": "10.5281/zenodo.16807551",
        "sourceUrl": "https://zenodo.org/records/16807551/files/Kelmarsh_SCADA_2017_3083.zip?download=1",
        "license": "CC-BY-4.0",
        "attribution": "Plumley, C., & Takeuchi, R. (Cubico Sustainable Investments Ltd). Kelmarsh wind farm data (v4). Zenodo. https://doi.org/10.5281/zenodo.16807551",
        "retrievedDate": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "sourceFiles": {
            "scadaZip": {
                "filename": os.path.basename(SCADA_ZIP),
                "bytes": os.path.getsize(SCADA_ZIP),
                "sha256": sha256_file(SCADA_ZIP),
                "md5": md5_file(SCADA_ZIP),
                "scadaMember": SCADA_MEMBER,
                "statusMember": STATUS_MEMBER,
            },
            "staticCsv": {
                "filename": os.path.basename(STATIC_CSV),
                "bytes": os.path.getsize(STATIC_CSV),
                "sha256": sha256_file(STATIC_CSV),
            },
            "signalMappingCsv": {
                "filename": os.path.basename(MAPPING_CSV),
                "bytes": os.path.getsize(MAPPING_CSV),
                "sha256": sha256_file(MAPPING_CSV),
                "matchedHeaders": f"{mapping_matched}/{len(mapping_rows)}",
            },
        },
        "derivedFiles": {
            "hourlyCsv": {
                "path": "data/benchmarks/kelmarsh_wt1_2017_hourly.csv",
                "bytes": os.path.getsize(OUT_CSV),
                "sha256": sha256_file(OUT_CSV),
                "rows": 8760,
            }
        },
        "timezone": "UTC",
        "rawSamplingInterval": "10 minutes",
        "derivedSamplingInterval": "1 hour (bucket start UTC)",
        "aggregationRules": {
            "minValidSubhourlySamples": MIN_VALID_SUBHOURLY,
            "expectedSubhourlySamples": EXPECTED_SUBHOURLY,
            "powerAggregation": "Arithmetic mean of valid 10-min `Power (kW)` readings; empty when <5/6 valid.",
            "negativeParasiticPower": "Preserved unchanged and flagged `negative_parasitic_power`.",
            "overRatedTransients": "Preserved unchanged (2050 < kW <= 2150) and flagged `over_rated_transient`.",
            "stopEvents": "Overlapped from Status CSV without deleting measurements; supports all-hours and fault-free evaluation.",
            "energyExportSpikes": "10-min Energy Export > 360 kWh flagged `raw_energy_export_spike`; power_kw derived from Power (kW).",
        },
        "rawStatistics": {
            **raw_stats,
            "status_events_by_type": dict(raw_stats["status_events_by_type"]),
        },
        "hourlySummary": {
            "totalHours": 8760,
            "completeHours": complete_hours,
            "incompleteHours": incomplete_hours,
            "completeCoveragePct": round(100 * complete_hours / 8760, 2),
            "stopOverlapHours": stop_hours,
            "faultFreeCompleteHours": fault_free_complete_hours,
            "negativeParasiticMeanHours": neg_hours,
            "overRatedMeanHours": over_rated_hours,
        },
    }

    with open(OUT_MANIFEST, "w", encoding="utf-8") as mf:
        json.dump(manifest, mf, indent=2)

    print(json.dumps({
        "derivedCsvBytes": os.path.getsize(OUT_CSV),
        "hourlySummary": manifest["hourlySummary"],
        "rawStatistics": manifest["rawStatistics"],
    }, indent=2))


if __name__ == "__main__":
    main()
