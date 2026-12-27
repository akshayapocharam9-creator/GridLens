# GridLens — Phase 4 Real-World Renewable Energy Benchmark Report

**Original SIP Concept (Preserved):** *Integration of AI and IoT for Smart Renewable Energy Management*
**Dataset-Prep Commit:** `09e7ec7` (kept strictly separate from forecasting changes)
**Automated Test Suite:** `25 / 25` passing (`node --test tests/*.test.js`, `493.97 ms`)

> **Critical Transparency Statement:** Every benchmark below strictly separates **(1) Synthetic Physics-Simulated Demo Data**, **(2) Real-World History-Only Recursive Forecasts (Operational)**, and **(3) Real-World Observed-Weather Diagnostics (Oracle Ceiling — NOT Operational)**. The two real datasets come from different countries, climates, years, and asset classes and are **never** combined into one physical site.

---

## 1. Dataset Provenance & Access Decisions

| Track | Dataset | Official Source / DOI | License | Status |
|---|---|---|---|---|
| **Wind (Real, Asset-Level)** | **Kelmarsh Wind Farm v4 — Turbine 1 (`KWF1`, Senvion MM92, 2,050 kW, UK, 2017)** | [zenodo.org/records/16807551](https://zenodo.org/records/16807551) · DOI `10.5281/zenodo.16807551` | `CC-BY-4.0` | **Completed & Verified** (`166.52 MB` ZIP MD5 exact match, `testzip() = None`, `60/60` signal headers matched) |
| **Solar (Planned Primary)** | **NIST Campus PV — 73.3 kW Roof Tilted Array** | [pvdata.nist.gov](https://pvdata.nist.gov/) · DOI `10.18434/M3S67G` | U.S. Gov Work | **Documented Access Limitation:** `data.nist.gov/od/id/ark:/88434/mds2-2167` lists zero direct CSV URLs (`pvdata.nist.gov` is a Svelte/Socket.IO/Arrow SPA calling Box API with Bearer token). On OEDI S3 (`pvdaq/csv/pvdata/system_id=4903/`), `NIST_Roof_1` is split into ~1,400 daily 1-min CSVs (~1.13 MB/day). **Not substituted silently.** |
| **Solar (Real, Asset-Level — Selected Alternative)** | **NREL PVDAQ 2023 Solar Data Prize — System `2107` (*Farm Solar Array*, 893 kW DC, Arbuckle CA, 2024 slice)** | `s3://oedi-data-lake/pvdaq/2023-solar-data-prize/2107_OEDI/` · DOI `10.25984/1846021` | `CC-BY-4.0` | **Completed & Verified** (`3.83 MB` across 4 compact files, explicit `°F → °C`, `mph → m/s`, `PST8PDT → UTC` conversions verified against June solar noon) |

Raw downloads remain strictly outside Git in `data/raw/` (verified via `git check-ignore`). Reproducible manifests live at:
- [kelmarsh_wt1_2017_manifest.json](file:///c:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/kelmarsh_wt1_2017_manifest.json)
- [pvdaq_2107_2024_manifest.json](file:///c:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/pvdaq_2107_2024_manifest.json)

---

## 2. Preprocessing & Data-Quality Statistics

### Kelmarsh Turbine 1 (2017) — `scripts/prepare_kelmarsh.py`
- **Raw 10-min rows:** `52,560 / 52,560` (`0` duplicates, `0` gaps > 600s, `628` rows / `1.19%` missing `NaN` core sensors).
- **Status/event log:** `7,365` events (`Informational: 7,133`, `Stop: 149`, `Warning: 62`, `Communication: 21`).
- **Hourly UTC aggregation (`≥ 5/6` valid samples):** `8,760` total hours → **`8,650` complete (`98.74%`)**, `110` flagged `incomplete_hour` (empty `power_kw`, never silently filled), `262` stop-event overlap hours (preserved), **`8,443` fault-free complete hours**.
- **Physical anomalies preserved & flagged:** `482` hourly means `< 0 kW` (auxiliary parasitic draw, raw min `-15.62 kW`), `47` hourly means `> 2,050 kW` (raw max `2,076.06 kW`), `1,329` raw 10-min `Energy Export` spikes `> 360 kWh` flagged.

### NREL PVDAQ System 2107 (2024) — `scripts/prepare_pvdaq_2107.py`
- **Raw files:** `32,155` 15-min meter rows (`0` missing), `73,077` 5-min POA irradiance rows (`0` missing, `1` row at `1,400 W/m²` sensor ceiling), `32,132` env rows (`20` missing temp, `2,777` missing wind).
- **Unit & timezone conversions:** `°F → °C` via `(F − 32) × 5/9`; `mph → m/s` via `× 0.44704`; `PST8PDT → UTC` (2024 US DST spring-forward handled; irradiance ends `2024-11-01` before fall-back).
- **Hourly UTC aggregation (`≥ 3/4` meter, `≥ 6/12` POA):** `7,343` total hours → **`7,343` complete meter (`100.0%`)**, **`6,953` complete meter + POA overlap (`94.69%`)**. Missing irradiance stays empty (never filled with `0`).

---

## 3. Stage 5 Forecasting Corrections Implemented

Implemented in [benchmarkForecast.js](file:///c:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/benchmarkForecast.js) and fixed `forwardHorizon` exact-timestamp lag lookup in [forecasting.js](file:///c:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/forecasting.js):

1. **Separated Operational vs. Oracle Tracks:** `historyOnlyRecursive` uses strictly past power lags (`t-1`, `t-24`, `t-168`, complete `≥20/24` rolling mean) + deterministic calendar features (`sin/cos` hour & day-of-year). `weatherOracleDiagnostic` uses target-hour observed weather and is explicitly tagged `isOracleDiagnostic: true` with a warning banner.
2. **True Multi-Step Recursive Horizons (`1h`, `6h`, `24h`):** Rolls predictions forward recursively from each test origin without feeding actual intermediate test-period power values into `lag1`, benchmarked against fair horizon-matched baselines (`persistence_h`, `seasonal_naive_24h`, `seasonal_naive_168h`, `moving_avg_24h`).
3. **Validation-Only Interval Calibration:** 3-way chronological split (`60%` train / `20%` validation / `20%` held-out test, zero shuffling). Empirical `q05`/`q95` intervals are computed strictly from **validation residuals**, and measured test **PICP (%)** + **mean width (kW)** are reported honestly.
4. **Strict Timestamp & Missing-Data Handling:** Exact hourly `Map` lookups reject incomplete lag/MA windows; missing weather rows are skipped and counted (`skippedMissingWeatherForOracle`) rather than filled with misleading constants.

---

## 4. Actual Real-World Benchmark Results

Reproduce anytime with: `node scripts/run_benchmarks.js` (saved to [benchmark_results.json](file:///c:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/benchmark_results.json)).

### A. Wind — Kelmarsh Turbine 1 (2017, Rated `2,050 kW`)
- **Usable lag-aligned hours:** `8,172` (`110` incomplete skipped, `478` missing-lag skipped, `0` missing oracle weather)
- **Splits:** Train `4,903` (`2017-01-08 → 2017-08-17`) · Val `1,634` (`2017-08-17 → 2017-10-24`) · Test `1,635` (`2017-10-24 → 2017-12-31`)

**Track 1 — History-Only Recursive (All Hours vs. Fault-Free):**

| Horizon | Scope (n) | Model | RMSE (kW) | MAE (kW) | nMAE % | R² | Skill vs. 24h Naive | Test PICP % (Width kW) |
|---|---|---|---:|---:|---:|---:|---:|---:|
| **1h** | All (`1,631`) | **Ridge Recursive** | **243.46** | 176.50 | 8.61% | 0.8546 | +0.6824 | **84.43%** (631.2) |
| **1h** | All (`1,631`) | Persistence (`h=1`) | 246.91 | 172.26 | 8.40% | 0.8504 | +0.6778 | — |
| **1h** | All (`1,631`) | Seasonal Naive 24h | 766.44 | 592.53 | 28.90% | -0.4410 | 0.0000 | — |
| **1h** | Fault-free (`1,615`) | Ridge Recursive | 242.51 | 175.72 | 8.57% | 0.8563 | +0.6833 | 84.52% (631.2) |
| **6h** | All (`1,616`) | **Ridge Recursive** | **481.32** | 378.48 | 18.46% | 0.4322 | +0.3704 | **81.56%** (1,246.0) |
| **6h** | All (`1,616`) | Persistence (`h=6`) | 515.47 | 379.69 | 18.52% | 0.3487 | +0.3257 | — |
| **6h** | Fault-free (`1,600`) | Ridge Recursive | 481.35 | 378.64 | 18.47% | 0.4344 | +0.3697 | 81.69% (1,245.9) |
| **24h** | All (`1,564`) | **Ridge Recursive** | **626.92** | 505.28 | 24.65% | 0.0472 | +0.1686 | **86.00%** (1,821.9) |
| **24h** | All (`1,564`) | Seasonal Naive 24h | 754.04 | 579.06 | 28.25% | -0.3785 | 0.0000 | — |
| **24h** | All (`1,564`) | Moving Avg 24h | 706.14 | 546.08 | 26.64% | -0.2089 | +0.0635 | — |
| **24h** | Fault-free (`1,549`) | Ridge Recursive | 627.95 | 506.35 | 24.70% | 0.0475 | +0.1669 | 85.99% (1,822.0) |

**Track 2 — Observed-Weather Oracle Diagnostic (NOT Operational):**
- All hours (`1,635`): RMSE **`167.93 kW`**, MAE `121.85 kW`, nMAE `5.94%`, R² **`0.9307`**, PICP **`84.53%`** (Width `434.6 kW`).
- Fault-free (`1,619`): RMSE **`165.93 kW`**, nMAE `5.91%`, R² **`0.9326`**, PICP **`84.62%`**.

### B. Solar — NREL PVDAQ System 2107 (2024, Rated `893 kW DC`)
- **Usable lag-aligned hours:** `7,175` (`0` incomplete meter skipped, `168` initial-lag skipped, **`395` missing oracle weather skipped**)
- **Splits:** Train `4,305` (`2024-01-08 → 2024-07-05`) · Val `1,435` (`2024-07-05 → 2024-09-03`) · Test `1,435` (`2024-09-03 → 2024-11-02`)

**Track 1 — History-Only Recursive (All Hours):**

| Horizon | n | Model | RMSE (kW) | MAE (kW) | nMAE % | R² | Skill vs. 24h Naive | Test PICP % (Width kW) |
|---|---:|---|---:|---:|---:|---:|---:|---:|
| **1h** | `1,434` | **Ridge Recursive** | **49.93** | 30.37 | 3.40% | 0.9464 | **+0.3497** | **83.68%** (95.6) |
| **1h** | `1,434` | Seasonal Naive 24h | 76.77 | 25.87 | 2.90% | 0.8732 | 0.0000 | — |
| **1h** | `1,434` | Persistence (`h=1`) | 81.28 | 48.13 | 5.39% | 0.8579 | -0.0587 | — |
| **6h** | `1,429` | Ridge Recursive | 89.44 | 57.91 | 6.48% | 0.8281 | **-0.1629** | **82.09%** (170.8) |
| **6h** | `1,429` | **Seasonal Naive 24h** | **76.91** | 25.95 | 2.91% | 0.8729 | 0.0000 | — |
| **24h** | `1,411` | Ridge Recursive | 88.17 | 56.59 | 6.34% | 0.8324 | **-0.1393** | **82.64%** (165.4) |
| **24h** | `1,411` | **Seasonal Naive 24h** | **77.39** | 26.25 | 2.94% | 0.8709 | 0.0000 | — |

**Track 2 — Observed-Weather Oracle Diagnostic (NOT Operational):**
- All hours (`1,356`): RMSE **`28.37 kW`**, MAE `15.78 kW`, nMAE `1.77%`, R² **`0.9834`**, PICP **`89.60%`** (Width `69.6 kW`).

---

## 5. Key Scientific Findings (Synthetic vs. Real vs. Oracle)

| Comparison | Synthetic Demo (Oracle) | Real Oracle Diagnostic (NOT Operational) | Real History-Only 24h Recursive |
|---|---:|---:|---:|
| **Wind R²** | `0.9989` | `0.9307` (Kelmarsh 1) | **`0.0472`** (Kelmarsh 1) |
| **Solar R²** | `0.9975` | `0.9834` (PVDAQ 2107) | **`0.8324`** (PVDAQ 2107) |

1. **Why synthetic R² misled:** Low-noise physics equations fed exact weather covariates look artificially near-perfect (`0.998+`). Real-world wind R² collapses to **`0.05` at 24h** without NWP wind forecasts — proving why archived weather forecasts are essential for utility-grade wind forecasting.
2. **Honest negative skill on PVDAQ 6h–24h:** Linear recursive Ridge loses to `seasonal_naive_24h` (`-0.16` / `-0.14` skill) because recursive updates drift slightly into nighttime hours and lack a clear-sky solar-elevation constraint or NWP cloud forecast.
3. **Empirical PICP under-covers nominal 90%:** Validation-calibrated intervals covered **`81.56%–86.00%`** on real history-only held-out test windows due to **seasonal regime shift** (summer validation → autumn/winter test) — justifying why GridLens never claims "90% coverage" without reporting measured PICP.

---

## 6. Limitations & Next Steps
- **No archived NWP weather forecasts bundled yet:** True operational day-ahead ML forecasting requires historical NWP forecast archives (e.g., Elia `ODS209`/Open-Meteo Previous Runs API).
- **Single-year seasonal shift:** 10–12 month chronological splits train on winter/summer and test on autumn/winter; multi-year expanding-window cross-validation would improve seasonal coverage.
- **Solar nighttime clamp on history-only:** Adding deterministic astronomical solar elevation (zero future weather!) to zero out night predictions would address PVDAQ's negative `6h`/`24h` skill score cleanly.
- **Real load data:** Deferred out of Phase 4 scope (OPSD future phase).
