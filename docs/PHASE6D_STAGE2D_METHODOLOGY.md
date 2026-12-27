# GridLens Phase 6D Stage 2D — Technical Methodology

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Baseline checkpoint:** `352b8b9` (`checkpoint-phase6d-2c-r1`, `56 / 56` tests passing)
- **Objective:** Investigate *why* physics-informed solar forecasting substantially beats raw-GHI Ridge yet struggles against `seasonal_naive_24h` in battery dispatch economics (notably `bess_2000kwh`), and test strictly causal regime-aware forecasting, uncertainty calibration, and dispatch-regret diagnostics.

---

## 1. Workstream A — Solar Operating Regimes ([solarRegimes.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/solarRegimes.js))

### Strict Separation of Label Spaces (Zero Leakage)
- **`classifyRetrospectiveRegime()`:** Uses **observed** target-hour `power_kw`, `poa_irradiance_wm2`, and prior-hour `poa_irradiance_wm2`. Used **exclusively** for post-hoc error attribution and dispatch-regret breakdowns — **never** fed as a forecast feature.
- **`classifyCausalForecastRegime()`:** Uses **only** information available at `originMs`: astronomical solar position (`elevationDeg`, `dayOfYear`), archived NWP forecast irradiance/cloud cover (`issued_at <= originMs`), forecast-derived clearness index `k_t`, prior-hour *forecast* ramp, and base physics AC forecast.

### Physical Threshold Derivation (`DEFAULT_REGIME_THRESHOLDS`)
| Threshold | Value | Physical Derivation |
|---|---:|---|
| `nightElevationDeg` | `0.0°` | Geometric horizon (no direct solar beam) |
| `lowElevationDeg` | `15.0°` | High airmass / low-incidence horizon shading band |
| `lowGenFractionOfDc` | `0.15` (`134 kW`) | Low-output shoulder / heavy-overcast operating band |
| `highGenFractionOfDc` | `0.50` (`446.5 kW`) | Upper half of `893 kW DC` array capacity |
| `rapidRampPoaWm2PerHr` | `180 W/m²/h` | `~18%` of STC irradiance (`1,000 W/m²`) changing within 1 hour |
| `clearSkyKtMin` / `cloudyKtMax` | `0.65` / `0.45` | Standard Liu–Jordan / Perez clearness-index thresholds (`k_t = GHI / GHI_ext_horiz`, guarded below `5°` elevation and `30 W/m²` extraterrestrial) |
| `clearSkyCloudPctMax` / `cloudyCloudPctMin` | `20%` / `60%` | Cloud-cover fallback when `k_t` is unavailable |
| `exportBoundaryBandKw` | `±75 kW` | Decision-sensitivity band around interconnection export cap (`500 kW` reference) |
| `touPeakStartLocalHour` – `touPeakEndLocalHour` | `14:00 – 17:00` | Pre-peak charging-to-peak-discharge ToU transition window (PDT) |

---

## 2. Workstream B — Regime-Aware Forecasting ([regimeForecasting.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/regimeForecasting.js))

All models use identical purged 3-way chronological splits (`COMMON_START = 2024-03-07`, `train <= 2024-07-29T03:00Z`, `validation = 2024-07-30T04:00Z → 2024-09-15T04:00Z` [late summer], `test = 2024-09-15T05:00Z → 2024-11-02T06:00Z` [autumn, `1,154` contiguous UTC hours]), train-calibrated effective AC ceiling (`704.80 kW`), and train-only scaling/derates:
1. `persistence_1h_ref` *(diagnostic only — unfair 1h lead advantage vs 24h models)*
2. `seasonal_naive_24h` *(operational 24h baseline)*
3. `history_only_ridge_24h` *(Phase 5)*
4. `raw_ghi_ridge_24h` *(Phase 6C-r1 baseline)*
5. `physics_ridge_iso_24h` *(isotropic POA + Faiman + lags + calendar)*
6. `physics_ridge_hd_24h` *(Hay-Davies POA + Faiman + lags + calendar)*
7. `regime_moe_ridge_hd_24h` *(Mixture-of-Experts piecewise Ridge trained strictly on `train` per causal bucket; `minRegimeSamples = 60`, global fallback)*
8. `regime_gated_hd_naive_24h` *(validation-selected static blend `w · HD + (1−w) · naive`, `w ∈ {0, 0.25, 0.5, 0.75, 1}`, `minValSamples = 25` — zero test tuning)*
9. `regime_gated_hd_iso_24h` *(validation-selected static blend `w · HD + (1−w) · ISO`, zero test tuning)*

**Uncertainty calibration:** Regime-conditional split-conformal nominal `90%` prediction intervals calibrated strictly on validation residuals (`minValSamples = 30`, global daylight fallback), compared against global daylight conformal intervals on held-out autumn test data (`PICP`, `meanWidthKw`, overall and per causal regime).

---

## 3. Workstream C — Dispatch Decision Intelligence & Regret Analysis

Uses the **unchanged** HiGHS MILP (`solveDispatchHorizon` + `stepBatteryState` + `DEFAULT_PHYSICS_PARAMS.battery.selfDischargePerHour = 0.00015`) across 4 distinct storage/export regimes (`ref_phase6c`, `bess_2000kwh`, `export_400kw`, `power_125kw`), measuring:
- Total and **regime-stratified dispatch regret** (`oracle_hourly_value − strategy_hourly_value`).
- **Decision sign-flips** vs. Oracle (`charge > +1 kW` vs. `discharge < −1 kW`).
- **Battery SoC trajectory summary** (`mean`, `std`, `min`, `max`, `%` hours at floor/ceiling) and **pre-peak SoC entering `16:00 PDT`**.
- **Reserve-aware dispatch ablation** (`reserveEnergyKwh = 100 kWh` with `physics_ridge_hd_ecmwf`).
- **Export-limit & import-limit violations**, curtailment avoided, export revenue, degradation cost, and curtailment penalty.

---

## 4. Workstream D — Independent Validation & Statistical Protocol

Reuses [stage2c_r1_stats_lib.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/scripts/lib/stage2c_r1_stats_lib.js) verbatim:
- Harmonized **`$0.01 / day`** unrounded zero-difference tolerance across both Wilcoxon signed-rank and exact Sign Test.
- Exact **Holm-Bonferroni** step-down FWER adjustment per case (`m = 9`) and globally (`m = 36`).
- Circular **moving-block bootstrap** (`L = 3, 5, 7`, `10,000` resamples, `seed = 20261227`) framed strictly as **sensitivity analyses of paired daily differences**, alongside lag-1 autocorrelation (`ac1`) quantifying stateful battery SoC carryover.
- Hard assertions: contiguous `1,154`-hour timeline, `issued_at <= originMs` on every horizon step, zero train/val/test overlap, zero test tuning.
