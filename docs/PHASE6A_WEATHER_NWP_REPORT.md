# GridLens Phase 6A Report — Weather Intelligence & Archived NWP Alignment

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Baseline commit:** `64cfe25` (tag `checkpoint-pre-phase6a`)
- **Primary research dataset:** NREL PVDAQ 2023 Solar Data Prize — System `2107` (*Farm Solar Array*, `893 kW DC`, Arbuckle, CA, `38.996306° N, -122.134111° W`, `CC-BY-4.0`, DOI `10.25984/1846021`)
- **Scope boundary:** Phase 6A only. No LP/MPC dispatch, predictive maintenance, MQTT, recommendation engine, or UI redesign implemented. Existing Phase 5 `data/benchmarks/benchmark_results.json` and archived original SIP frontend remain untouched.

---

## 1. Open-Meteo Archived NWP API Evaluation

All three endpoints were probed over HTTPS for `38.996306° N, -122.134111° W` across `2024-01-01 → 2024-11-02`:

| API Product | Endpoint | Empirical Result | Day-Ahead (~24h) Suitability |
|---|---|---|---|
| **Previous Runs API** ✅ *Selected* | `https://previous-runs-api.open-meteo.com/v1/forecast` | `gfs_seamless` & `icon_seamless`: `6,924 / 7,368` contiguous hours (`2024-01-19T12:00Z → 2024-11-02T23:00Z`, zero internal gaps). `ecmwf_ifs025`: `5,792` solar hours (`2024-03-06T16:00Z → 2024-11-02T23:00Z`). | **Selected.** Only free archive exposing fixed daily lead-time offsets (`*_previous_day1` ≈ 24h ahead). `prev_day1` differs meaningfully from `cur` (e.g., `2024-01-20T20:00Z`: `134.0` vs `487.0 W/m²`). |
| Historical Forecast API | `https://historical-forecast-api.open-meteo.com/v1/forecast` | `7,368 / 7,368` for `gfs_seamless`/`icon_seamless` (`5,825` for `ecmwf_ifs025`). | **Rejected as primary.** Stitches the earliest 0–3/6h hours of successive runs into a continuous series — does *not* preserve day-ahead lead time. |
| Single Runs API | `https://single-runs-api.open-meteo.com/v1/forecast` | HTTP `400` (`"The requested model run is not available"`) on all probed 2024 dates (`2024-01-10`, `2024-03-15`, `2024-06-15`) across all 4 model options. | **Unavailable for 2024.** Short historical retention window. |

### `issued_at` & Lead-Time Convention
- Open-Meteo's Previous Runs API exposes fixed daily offset cohorts (`_previous_day1` ≈ 24h ahead) rather than exact synoptic initialization cycles (`00Z/06Z/12Z/18Z`).
- `issued_at` is therefore stored explicitly as nominal `valid_at - 24h` with `lead_hours = 24` (`precision: "nominal_day_offset_24h"`).
- Note: `best_match` resolved identically to `gfs_seamless` at Arbuckle, CA (`grid=(38.99907, -122.133705)`, `elev=110.0 m`), so explicit `models=` identifiers were fetched instead of opaque `best_match`.

### Radiation Timestamp Alignment Diagnostic (`gfs_seamless` vs. PVDAQ Observed POA)
`pvdaq_2107_2024_hourly.csv` uses **hour-beginning** buckets `[t, t+1h)` labeled `t`, whereas Open-Meteo `shortwave_radiation` is a **preceding-hour mean** (hour-ending) and `shortwave_radiation_instant` is instantaneous:

| Variable | Shift vs. PVDAQ `t` | Daylight Samples | Pearson `r` | MAE (W/m²) |
|---|---|---:|---:|---:|
| `shortwave_radiation` (mean) | `-1h` | 4,008 | `0.70533` | `220.69` |
| `shortwave_radiation` (mean) | `+0h` | 3,725 | `0.87609` | `128.50` |
| `shortwave_radiation` (mean) | `+1h` | 3,625 | `0.91250` | `102.24` |
| `shortwave_radiation_instant` | `-1h` | 3,947 | `0.81708` | `169.06` |
| **`shortwave_radiation_instant`** | **`+0h`** | **3,663** | **`0.92283`** | **`98.76`** |
| `shortwave_radiation_instant` | `+1h` | 3,640 | `0.86591` | `136.49` |

Raw `valid_at` timestamps are preserved **untouched** in `data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv` (zero silent shifting). Primary experiments use strictly causal zero-shift alignment (`valid_at === targetMs`, `issued_at <= originMs`).

---

## 2. Archived Raw Files, Derived Artifact & Checksums

Raw API JSON responses are preserved untouched under git-ignored `data/raw/nwp_open_meteo/`:

| Model | Upstream Center | Raw Bytes | SHA-256 | Non-Null Solar Window (UTC) |
|---|---|---:|---|---|
| `gfs_seamless` | NOAA NCEP GFS Seamless | 438,627 | `e7dbd6c24859c33307f862235243717c1a27628eb390819b3476ef4fd9c7765e` | `2024-01-19T12:00Z → 2024-11-02T23:00Z` (`6,924` hrs) |
| `icon_seamless` | DWD ICON Seamless | 437,908 | `ea331b2234aca4cd68bb5d728232a86b50d0894029a6ce2a39f04765134653d5` | `2024-01-19T12:00Z → 2024-11-02T23:00Z` (`6,924` hrs) |
| `ecmwf_ifs025` | ECMWF IFS 0.25° | 442,677 | `a3729778925de61626ce400ad824a7044d389f8f5137f687121c8b7387db566e` | `2024-03-06T16:00Z → 2024-11-02T23:00Z` (`5,792` solar / `6,554` any) |

Derived CSV (`data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv`): `3,114,667` bytes, `20,402` rows across the 3 strictly separated `model` labels, SHA-256 `4bd9798f16adfccd57073a267c3784d35d63b0b7fc9de474cc44db80fd35369e`. Manifest: `data/benchmarks/pvdaq_2107_2024_nwp_manifest.json`.

Variables fetched (`*_previous_day1`, missing preserved as empty/NULL):
`shortwave_radiation`, `shortwave_radiation_instant`, `direct_normal_irradiance`, `diffuse_radiation`, `temperature_2m`, `cloud_cover`, `wind_speed_10m`, `relative_humidity_2m`, `precipitation`.

---

## 3. Licensing & Attribution

- **Weather data license:** `CC BY 4.0` — attribution: *"Weather data by Open-Meteo.com, aggregating NOAA NCEP GFS, DWD ICON, and ECMWF IFS outputs."*
- **Free API service terms:** Open-Meteo's free public API endpoints (`previous-runs-api.open-meteo.com`, `api.open-meteo.com`) are strictly for **non-commercial use** and subject to daily call limits.
- **Commercial deployment:** Commercial use requires a paid Open-Meteo subscription (`customer-api.open-meteo.com`) or self-hosting the AGPLv3 Open-Meteo server.
- Note: These terms are distinct from the `CC BY 4.0` license covering the underlying meteorological data.

---

## 4. Additive SQLite Schema & Persistence

Added via idempotent `applySchema(db)` (`schema_migrations` version `2`, name `phase6a_weather_forecasts`):
- New table **`weather_forecasts`** (strictly separate from `telemetry`): stores `site_id`, `latitude`, `longitude`, `issued_at`, `valid_at`, `lead_hours (>= 0)`, `source`, `model`, `irradiance_wm2`, `ghi_instant_wm2`, `dni_wm2`, `diffuse_wm2`, `ambient_temp_c`, `cloud_cover_pct`, `wind_speed_ms`, `relative_humidity_pct`, `precipitation_mm`, `raw_variables_json`, `provenance`, `retrieved_at`.
- **`UNIQUE(site_id, model, issued_at, valid_at)` + `INSERT OR IGNORE`**: append-only versioned storage; previous runs are **never overwritten**.
- **`weatherStore.js`** refuses to persist `climatology_fallback` as NWP, rejects `issued_at > valid_at` and invalid timestamps, stores missing/out-of-range fields strictly as SQL `NULL`, and exposes `getCausalForecast(..., { maxIssuedAt })`.
- **`weather.js`** persists valid live Open-Meteo responses automatically (when `db` is supplied) while falling back cleanly offline/on timeout/HTTP 500/malformed JSON/all-null responses without polluting `weather_forecasts`.
- Read-only **`GET /api/weather/runs`** returns metadata summaries only (no raw dumps).

---

## 5. Fair 3-Way A/B/C Solar Day-Ahead (24h) Experiment Results

All experiments use purged 3-way chronological splits (`targetMs <= tEnd`; `originMs > tEnd && targetMs <= vEnd`; `originMs > vEnd`), train-only feature scaling & Ridge fitting (`λ = 1.5`), validation-only interval calibration, NOAA astronomical solar-elevation night clamp (`< -2° → 0 kW`, zero weather data), and **identical held-out valid UTC timestamps** across A, B1, B2, and C.

### 5.1 Primary Full-Archive Window (`2024-01-19 → 2024-11-02`, test `2024-09-04T18:00Z → 2024-11-02T06:00Z`, `n = 1,282`, 24h Naive RMSE = `72.372 kW`)

| Model / Track | Oracle? | RMSE (kW) | MAE (kW) | R² | Skill vs 24h | Skill vs Hist | Daylight RMSE | Asym PICP (90% nom.) | 30d Conf PICP |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **A. History-Only Direct 24h** | No | `65.759` | `31.514` | `0.9106` | `+0.0914` | `0.0000` | `91.460` | `80.66%` | `77.38%` |
| **B1. `gfs_seamless` + Lags** *(negative result)* | No | `67.459` | `37.431` | `0.9059` | `+0.0679` | **`-0.0259`** | `93.746` | `73.40%` | `66.22%` |
| B2. `gfs_seamless` Only (no lags) | No | `76.987` | `43.225` | `0.8774` | `-0.0638` | `-0.1707` | `107.022` | `72.31%` | `64.98%` |
| **B1. `icon_seamless` + Lags** | No | **`56.789`** | **`29.476`** | **`0.9333`** | **`+0.2153`** | **`+0.1364`** | **`78.870`** | `82.29%` | `74.02%` |
| B2. `icon_seamless` Only (no lags) | No | `67.494` | `36.849` | `0.9058` | `+0.0674` | `-0.0264` | `93.792` | `75.82%` | `69.27%` |
| **C. Perfect-Weather Oracle Diagnostic** | **YES** | `26.210` | `14.719` | `0.9858` | `+0.6378` | `+0.6014` | `36.291` | `90.25%` | `93.06%` |

- **Hour-ending `+1h` sensitivity test (`gfs_seamless`):** Shifting preceding-hour mean radiation (`ghi/dni/dhi`) by `+1h` (nominal 23h lead) *degraded* `gfs_seamless` further on the full window (`B1 RMSE 67.459 → 71.588 kW`, `Skill vs Hist -0.0886`).

### 5.2 Controlled Common-Window Comparison (`2024-03-07 → 2024-11-02`, test `2024-09-15 → 2024-11-02`, `n = 1,038` identical timestamps, 24h Naive RMSE = `80.195 kW`)

Controls for `ecmwf_ifs025` starting `2024-03-06T16:00Z` so all three centers share identical train/val/test timestamps:

| NWP Model | Hist-Only (A) | NWP + Lags (B1) | Skill vs Hist | NWP Only (B2) | Asym PICP (B1) | 30d Conf PICP (B1) | Oracle (C) |
|---|---:|---:|---:|---:|---:|---:|---:|
| **`gfs_seamless`** | `67.518 kW` | **`54.502 kW`** | **`+0.1928`** | `57.655 kW` | `77.46%` | `79.48%` | `27.383 kW` |
| **`icon_seamless`** | `67.518 kW` | **`53.057 kW`** | **`+0.2142`** | `56.746 kW` | `79.96%` | `79.29%` | `27.383 kW` |
| **`ecmwf_ifs025`** | `67.518 kW` | **`50.997 kW`** | **`+0.2447`** | `54.449 kW` | `75.14%` | `77.84%` | `27.383 kW` |

*(Uncontrolled `ecmwf_ifs025` from `2024-03-06T16:00Z`, `n = 1,068`: `Hist 65.900`, `B1 47.458 kW`, `R² 0.9527`, `Skill vs Hist +0.2798`, `30d Conf PICP 83.80%`.)*

### 5.3 Root-Cause Diagnosis: Why `gfs_seamless` Flipped from `-2.6%` to `+19.3%`
Daylight residual check (`> 20 W/m²`) comparing NWP horizontal `ghi_instant_wm2` against PVDAQ observed **POA** irradiance:

| Period | `gfs_seamless` Bias (MAE) | `icon_seamless` Bias (MAE) | `ecmwf_ifs025` Bias (MAE) |
|---|---|---|---|
| Mar 07 – Jul 15 (`TRAIN`) | `+33.44` (`94.29 W/m²`) | `+18.58` (`86.63 W/m²`) | `+18.19` (`88.20 W/m²`) |
| Jul 16 – Sep 13 (`VAL`) | `+33.99` (`76.17 W/m²`) | `+19.55` (`75.84 W/m²`) | `+24.77` (`75.08 W/m²`) |
| **Sep 14 – Nov 02 (`TEST`)** | **`-101.73` (`125.34 W/m²`)** | **`-103.42` (`129.37 W/m²`)** | **`-104.88` (`133.70 W/m²`)** |

**Key findings:**
1. All three NWP archives provide **horizontal GHI**, while PVDAQ `2107` measures **tilted POA irradiance** (where autumn low-elevation sun produces ~100 W/m² more POA than horizontal GHI).
2. On the full Jan–Nov window, combining winter/spring regime + summer solstice skewed linear Ridge weights on collinear GFS radiation channels, causing `gfs_seamless` to *underperform* History-Only (`-2.6%`).
3. On the common Mar–Nov window, **all three archived NWP models substantially outperform History-Only** (`+19.3%` to `+24.5%` RMSE skill vs. History-Only; `+32.0%` to `+36.4%` vs. 24h Naive), led by `ecmwf_ifs025` (`51.00 kW`).
4. Even the strongest NWP model (`51.00 kW`) remains nearly **2× higher RMSE than the observed-POA Oracle diagnostic (`27.38 kW`)**, transparently bounding both genuine NWP forecast error and the horizontal-GHI-to-POA transposition gap.
5. **Interval calibration remains under-covered** (`73–84%` empirical PICP vs. `90%` nominal) under seasonal shift — proving why validation-calibrated intervals must be monitored empirically and never advertised as guaranteed 90% coverage.

---

## 6. Verification Executed

- **Phase 5 reproducibility:** Re-running `node scripts/run_benchmarks.js` matched committed `data/benchmarks/benchmark_results.json` identically (excluding `generatedAt`).
- **Automated test suite (`node --test` across 10 test files):** **`31 / 31` passed** (`585.0 ms`), including 5 new Phase 6A tests in `tests/weather_nwp.test.js` covering idempotent additive migration, immutable append-only run persistence, NULL preservation, causality enforcement, timeout/HTTP 500/malformed/offline fallback resilience, `GET /api/weather/runs`, forecasting `null`-irradiance safety, and derived CSV/JSON integrity.
- **Real headless Chrome `159.0.8154.113` regression verification:** Passed all 7 user journeys, **all 10 forecast rows** (`4` synthetic demo + `3` wind + `3` solar) with `parityMismatches: []`, `0` console/JS/network/CSP errors, clean desktop/tablet/mobile responsive checks, and honest climatology-fallback badges (`hasNwpBadge: false`).

---

## 7. Files Added / Modified in Phase 6A

- **Added:**
  - `scripts/fetch_pvdaq_2107_nwp.py`
  - `data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv`
  - `data/benchmarks/pvdaq_2107_2024_nwp_manifest.json`
  - `backend/src/services/weatherStore.js`
  - `backend/src/services/nwpBenchmark.js`
  - `scripts/run_nwp_benchmark.js`
  - `data/benchmarks/nwp_benchmark_results.json`
  - `tests/weather_nwp.test.js`
  - `docs/PHASE6A_WEATHER_NWP_REPORT.md`
- **Modified (minimal additive changes):**
  - `backend/src/db/schema.js` (additive `schema_migrations` + `weather_forecasts`)
  - `backend/src/services/weather.js` (nullable weather parsing + immutable snapshot persistence when live)
  - `backend/src/services/forecasting.js` (guard `null` irradiance/wind from becoming `0` in `forwardHorizon`)
  - `backend/src/server.js` (pass `db` to `createWeatherService`)
  - `backend/src/routes/api.js` (read-only `GET /api/weather/runs`)

---

## 8. Remaining Limitations

1. Previous Runs API offers daily offset cohorts (`_previous_day1`), not exact synoptic cycle init times (`00Z/06Z/12Z/18Z`).
2. Verified array tilt/azimuth metadata for PVDAQ `2107` was not confirmed, so horizontal GHI was retained rather than guessing a `global_tilted_irradiance` tilt angle.
3. Full-year winter coverage (Jan 1–18, 2024) is absent from Open-Meteo's Previous Runs archive; `ecmwf_ifs025` solar begins `2024-03-06T16:00Z`.
4. Empirical interval coverage (`73–84%`) remains below nominal `90%` across the autumn solar-geometry shift.
5. Free Open-Meteo endpoints are non-commercial only; production commercial operation requires paid API access or self-hosting.
