# GridLens Phase 6C Report — Weather-Informed Forecast-to-Dispatch Integration

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Baseline commit:** `7b4eb0b` (`checkpoint-phase6b-final`)
- **Scope:** Connected Phase 6A archived NWP intelligence directly to the Phase 6B HiGHS MILP battery optimizer across two strictly separated tracks:
  - **Track A (Pure Real-Data Solar + Battery):** NREL PVDAQ System `2107` (`893 kW DC`, Arbuckle, CA, `CC-BY-4.0`, DOI `10.25984/1846021`), **`loadKw = 0` everywhere (zero invented site load)**, comparing 6 operational forecasters + perfect-foresight oracle across `1,038` identical held-out test hours (`2024-09-15 → 2024-11-02`).
  - **Track B (App/API Integration):** Wired strictly site-scoped causal `weather_forecasts` lookup (`getCausalForecast(..., { maxIssuedAt })`) into `POST /api/storage/optimize`, preserving honest `causal_24h_seasonal_naive_no_future_leakage` fallback when no matching site NWP snapshot exists (never cross-joining Arbuckle CA onto synthetic Hyderabad!).

---

## 1. Track A — Pure Real-Data Solar + Battery Dispatch Results (`PVDAQ 2107`, `n = 1,038` hrs)

**Configuration:** `1,000 kWh / 250 kW` BESS, `90% RTE`, `15–95% SoC`, `E_init = E_target = 50%`, `maxGridExport = 500 kW` interconnection cap, degradation `$0.015/kWh` throughput, curtailment penalty `$0.01/kWh`, **illustrative** California duck-curve ToU export tariff (`$0.04/kWh` `00–16h`, `$0.18/kWh` `16–21h`, `$0.08/kWh` `21–24h` PDT — *demonstration assumption, NOT an actual utility PPA*).

- **No-Storage Baseline:** `165,107.84 kWh` exported, **`8,916.80 kWh` curtailed**, **`$8,875.52`** net value.

| Strategy | Oracle? | Net Value (USD) | Gain vs No Storage | Value Captured vs Naive* | Curtailment Avoided (kWh) | EFC | Valid |
|---|---|---:|---:|---:|---:|---:|---|
| Rolling MILP + `seasonal_naive_24h` | No | **`$12,782.92`** | `+$3,907.40` | `0.00%` | **`7,054.62`** | `37.39` | `true` |
| Rolling MILP + History-Only Ridge | No | `$12,682.26` | `+$3,806.74` | `-64.82%` | `5,888.24` | `37.38` | `true` |
| Rolling MILP + `gfs_seamless` NWP Ridge | No | `$12,665.04` | `+$3,789.52` | `-75.90%` | `5,605.15` | `37.38` | `true` |
| Rolling MILP + `icon_seamless` NWP Ridge | No | `$12,660.40` | `+$3,784.88` | `-78.89%` | `5,639.80` | `37.38` | `true` |
| Rolling MILP + `ecmwf_ifs025` NWP Ridge | No | `$12,658.48` | `+$3,782.96` | `-80.13%` | `5,560.96` | `37.38` | `true` |
| Rolling MILP + `ecmwf_ifs025` + `100 kWh` reserve | No | `$12,141.58` | `+$3,266.06` | `-412.97%` | `4,012.35` | `32.77` | `true` |
| **Perfect-Foresight Oracle MILP** | **YES** | **`$12,938.22`** | `+$4,062.70` | **`100.00%`** | **`8,916.80`** | `37.39` | `true` |

*\*`Value Captured vs Naive = (Net_model - Net_naive) / (Net_oracle - Net_naive)`. All 7 strategies ended at exact `50.0%` SoC (`0 kWh` terminal delta) with zero solver failures and zero constraint violations.*

---

## 2. Key Scientific Finding: Why Lower RMSE Produced Lower Dispatch Revenue

**Better overall RMSE did NOT translate into higher battery dispatch revenue on this autumn export-capped site.** Comparing forecast behavior specifically on the **`140` real midday clipping hours (`actual > 500 kW`)**:

| Forecaster | Overall RMSE (kW) | Bias @ Clipping Hours (`>500 kW`) | Clipping Recall (`pred > 500 kW`) | Net Value (USD) |
|---|---:|---:|---:|---:|
| **`seasonal_naive_24h`** | `80.20` | **`-44.69 kW`** | **`110 / 140` (78.6%)** | **`$12,782.92`** |
| History-Only Direct 24h Ridge | `67.52` | `-67.31 kW` | `90 / 140` (64.3%) | `$12,682.26` |
| `gfs_seamless` NWP Ridge | `54.50` | `-74.57 kW` | `71 / 140` (50.7%) | `$12,665.04` |
| `icon_seamless` NWP Ridge | `53.06` | `-74.70 kW` | `74 / 140` (52.9%) | `$12,660.40` |
| **`ecmwf_ifs025` NWP Ridge** | **`51.00`** | **`-75.16 kW`** | **`72 / 140` (51.4%)** | **`$12,658.48`** |
| Oracle Weather *(NOT operational)* | `27.38` | `+16.53 kW` | `134 / 140` (95.7%) | `$12,938.22` |

**Root cause:**
1. All three archived NWP models supply **horizontal GHI**, which underpredicts PVDAQ `2107`'s **tilted POA irradiance** during autumn low-elevation sun (Phase 6A showed bias flipping from `+18..+34 W/m²` in Mar–Sep to `-102..-105 W/m²` in Sep–Nov).
2. Under-predicting midday peaks by **`-75 kW`** cut `>500 kW` clipping recall from `78.6%` (`seasonal_naive`) to `50.7–52.9%` (`NWP Ridge`), causing the optimizer to fail to reserve charging headroom ahead of afternoon clipping (`-1,494 kWh` more curtailment than seasonal-naive, costing `$124.44`).
3. Adding a static **`100 kWh` reserve** on `ecmwf_ifs025` reduced usable cycling span (`800 → 700 kWh`), forfeiting `$516.90` of evening peak export arbitrage.
4. **Operational takeaway:** Evaluating renewable forecasters purely by aggregate RMSE misses asymmetric decision value. Aligning tilted-POA irradiance transposition and bias-correcting upper tails (`> export cap`) are higher-leverage improvements than shrinking average RMSE alone.

---

## 3. Track B — Site-Scoped Causal `weather_forecasts` API & UI Integration

- **`backend/src/services/nwpBenchmark.js`**: Added backward-compatible `returnSeries = false` flag (omits `testSeries` by default; preserves Phase 6A output verbatim).
- **`backend/src/services/lpOptimizer.js` (`runDbStorageOptimization`)**:
  - Checks `weather_forecasts` strictly for matching `siteId` (default `'default_site'`). Never mixes `pvdaq_2107` (Arbuckle CA) with the Hyderabad demo site.
  - Uses `getCausalForecast(db, { siteId, validAt, model, maxIssuedAt: originTs })` — strictly causal, never leaking future-issued runs or `climatology_fallback`.
  - Converts causal NWP irradiance/temp/wind via existing `physics.js` (`computeSolarPowerKw`, `computeWindPowerKw`) and retains causal 24h seasonal-naive load forecast.
  - Reports `forecastBasis` (`'causal_nwp_weather_forecasts_plus_naive_load'` vs. honest fallback `'causal_24h_seasonal_naive_no_future_leakage'`) plus full `weatherContext`.
- **`backend/src/routes/api.js`**: Accepts optional `siteId` and `nwpModel` on `POST /api/storage/optimize`.
- **`frontend/src/views/storage.js`**: Displays the real `forecastBasis`, weather model name, coverage %, and `siteId` returned by the backend (never claiming NWP on seasonal-naive fallback).

---

## 4. Verification Executed

- **Phase 5, 6A, and 6B benchmark integrity vs. `7b4eb0b`:** `benchmark_results.json`, `nwp_benchmark_results.json`, and `phase6b_dispatch_results.json` all **UNCHANGED**.
- **Full Node test suite:** **`45 / 45` passed** (`2.10 s`), including 3 new tests in [phase6c_nwp_dispatch.test.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/tests/phase6c_nwp_dispatch.test.js) covering `returnSeries` causality, strict `siteId` isolation (`pvdaq_2107` never read by `default_site`), causal NWP activation, and Track A zero-load/validity invariants.
- **Real headless Chrome `159.0.8154.113` regression:** Passed (`consoleErrors: []`, `exceptions: []`, `failedRequests: []`, `cspViolations: []`, `forecastTotalRows: 10`, `parityMismatches: []`, `storageOk: true`).

## 5. Files Added / Modified
- **Added:** `scripts/run_phase6c_dispatch_benchmark.js`, `data/benchmarks/phase6c_nwp_dispatch_results.json`, `tests/phase6c_nwp_dispatch.test.js`, `docs/PHASE6C_NWP_DISPATCH_REPORT.md`
- **Modified:** `backend/src/services/nwpBenchmark.js`, `backend/src/services/lpOptimizer.js`, `backend/src/routes/api.js`, `frontend/src/views/storage.js`

## 6. Remaining Limitations
- Track A uses an illustrative California duck-curve export tariff (`$0.04/$0.18/$0.08/kWh`) and `500 kW` export cap, not an actual utility PPA contract.
- Archived Open-Meteo Previous Runs provides daily offset cohorts (`_previous_day1`, nominal 24h lead), not exact synoptic init times (`00Z/06Z/12Z/18Z`).
- Horizontal GHI vs. tilted POA seasonal bias remains un-transposed because verified array tilt/azimuth metadata for PVDAQ `2107` was not confirmed.
- Simulation-only decision support; no physical battery actuation or hardware deployment.
