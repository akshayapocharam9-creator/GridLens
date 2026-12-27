# GridLens Phase 6D Stage 2E — Cross-Site Generalization & Adaptive Forecast Reliability

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Pre-edit checkpoint:** `checkpoint-pre-phase6d-2e` (`b49badf`, `checkpoint-phase6d-2d`)
- **Scope:** Second real-world solar site onboarding (`PVDAQ 9068`, Kersey, CO, `16` months across all 4 seasons), causal distribution-shift monitoring, adaptive conformal reliability evaluation (including Gibbs & Candès 2021 **ACI**), bidirectional zero-shot cross-site transfer (`2107 CA` ↔ `9068 CO`), and scaled `5 MWh` dispatch robustness check. **Zero modifications** to `solarPhysics.js`, `forecasting.js`, `lpOptimizer.js`, live Track B, original SIP archive, or any Phase 5–6D Stage 2D artifact.
- **Deliverables:**
  - Site 2 fetcher/preprocessor & manifest: [prepare_pvdaq_9068.py](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/scripts/prepare_pvdaq_9068.py), [pvdaq_9068_2024_2025_manifest.json](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/pvdaq_9068_2024_2025_manifest.json), [pvdaq_9068_2024_2025_hourly.csv](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/pvdaq_9068_2024_2025_hourly.csv), [pvdaq_9068_2024_2025_nwp_gfs.csv](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/pvdaq_9068_2024_2025_nwp_gfs.csv)
  - Modules & tests: [driftMonitor.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/driftMonitor.js), [adaptiveCalibration.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/adaptiveCalibration.js), [drift_monitor.test.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/tests/drift_monitor.test.js), [adaptive_calibration.test.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/tests/adaptive_calibration.test.js)
  - Benchmark & results: [run_phase6d_stage2e_benchmark.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/scripts/run_phase6d_stage2e_benchmark.js), [phase6d_stage2e_multisite_results.json](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/phase6d_stage2e_multisite_results.json)
  - Methodology: [PHASE6D_STAGE2E_METHODOLOGY.md](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/docs/PHASE6D_STAGE2E_METHODOLOGY.md)

---

## 1. Workstream A — Verified Second Real-World Site (`PVDAQ 9068`, Kersey, CO)

- **Source / License:** NREL PVDAQ 2023 Solar Data Prize (`OEDI`, DOI `10.25984/1846021`, `CC-BY-4.0`). Raw files kept git-ignored under `data/raw/pvdaq_9068/` and `data/raw/nwp_open_meteo/pvdaq_9068/`.
- **Physical contrast vs. Site 1 (`PVDAQ 2107`):** `40.3864°N, -104.5512°W`, **`1,407 m` elevation**, cold semi-arid **`Bsk`** climate, **`4,738 kW DC` / `3,820 kW AC`** (`5.3×` larger!), **single-axis tracker** (`azimuth 180°`).
- **Critical SCADA data-quality finding:** `9068_meter_data_20240101_20250430.csv` (`meter_150150`) was **audited and rejected** due to missing `Mar 2024`, register spikes to `14,835 kW` at `POA = 0` (`Aug–Sep 2024`), and sign-inverted readings to `-728 kW` (`Oct–Dec 2024`). Parent inverter channels **`inv_150143 + inv_150144`** are clean across **all 16 months**: `11,296 / 11,454` complete hours (`98.62%`), `max = 3,798.0 kW` (`99.4%` of `3,820 kW` nominal AC), `0` duplicates. *(Note: `max_abs_submod_diff_kw = 1,575.9 kW` reflects occasional single-sample sub-module reporting dropout while parent inverter totals remained intact.)*
- **Timezone verified:** `timezone_code: 7` confirmed as **fixed `UTC-7` (MST year-round)** via June–July correlation with `sin(elevation)` (`MST r = 0.65823` vs `MDT r = 0.61501`).
- **NWP archive (`gfs_seamless`, Open-Meteo Previous Runs):** `11,220 / 11,664` hours (`96.19%`) across all 7 variables (`2024-01-19 → 2025-04-30`).
- **Excluded OEDI candidates documented:** `PVDAQ 2105` (Maui HI, ends `2023-11-15`, no 2024 overlap, `tilt/azimuth: varies`), `7333` & `9069` (large multi-file combiner/per-string archives without compact 2024 meter).

---

## 2. Workstream B — Causal Distribution-Shift Detection

| Site / Model | Issuance Shift (`train → test`) | `irr PSI` | `temp PSI` | Regime `TVD` | Residual `RMSE` Ratio (`val → test`) | Page-Hinkley Drift Type |
|---|---|---:|---:|---:|---:|---|
| `2107 / gfs_seamless` | **`major_shift`** | **`0.9119`** | `0.2605` | `0.1140` | **`1.914×`** (`34.05 → 65.17 kW`) | `sudden_shift` (`120` alarms) |
| `2107 / icon_seamless` | **`major_shift`** | **`0.9234`** | `0.1602` | `0.1066` | **`1.804×`** (`36.32 → 65.53 kW`) | `sudden_shift` (`152` alarms) |
| `2107 / ecmwf_ifs025` | **`major_shift`** | **`0.9150`** | `0.3520` | `0.1066` | **`1.958×`** (`32.01 → 62.67 kW`) | `sudden_shift` (`125` alarms) |
| `9068 / gfs_seamless` | **`major_shift`** | `0.1549` | **`0.5433`** | `0.1313` | **`0.745×`** *(errors shrank!)* | `sudden_shift` (`2,243` alarms*) |

*\*Engineering limitation flagged: Default Page-Hinkley parameters (`delta = 5 kW, lambda = 120 kW`) are unnormalized — calibrated for `893 kW` Site 1, so they over-trigger on `4,738 kW` Site 2. Future live use should normalize `delta`/`lambda` by `dc_capacity_kw`.*

---

## 3. Workstream C — Adaptive Forecast Reliability (Nominal `90%` Daylight Target, Causal `24h` Reveal Lag)

**Major positive breakthrough:** **`aci_336h_g0_02` (Gibbs & Candès 2021 Adaptive Conformal Inference, `W=336h, γ=0.02`) achieved `CALIBRATED_within_3pp_daylight` on `4 / 4` site × NWP tracks** — versus **`0 / 4`** for `static_split_conformal`!

| Site / Model | `static_split` (PICP / Width / Winkler) | `rolling_336h` | `rolling_regime_336h` | **`aci_336h_g0_02`** | Honest Verdict |
|---|---|---|---|---|---|
| `2107 / GFS` | `69.4% / 103.4 / 578.4` *(under)* | `83.2% / 172.0 / 432.0` | `84.4% / 225.4 / 474.7` | **`88.6% / 249.9 / 440.0`** | **CALIBRATED (±3 pp), −23.9% Winkler** |
| `2107 / ICON` | `65.8% / 115.7 / 548.3` *(under)* | `84.7% / 180.2 / 429.6` | `84.5% / 239.2 / 480.4` | **`88.0% / 255.4 / 416.3`** | **CALIBRATED (±3 pp), −24.1% Winkler** |
| `2107 / ECMWF` | `70.4% / 110.8 / 528.9` *(under)* | `84.2% / 162.6 / 394.9` | `85.6% / 213.2 / 435.9` | **`87.9% / 236.5 / 415.5`** | **CALIBRATED (±3 pp), −21.5% Winkler** |
| `9068 / GFS` *(7.5 mo)* | `95.1% / 2407.5 / 2705.5` *(over)* | `89.6% / 2043.0 / 2692.4` | **`89.4% / 1993.4 / 2675.0`** | **`89.7% / 2075.9 / 2752.2`** | **CALIBRATED (±3 pp), −13.8% to −17.2% width** |

- Monthly `9068` stability (`aci_336h_g0_02`): overall monthly PICP stayed flat in **`91.6%–93.9%`** across all 8 test months (`Sep 2024 → Apr 2025`), shrinking quiet winter width (`Nov: 921.7 → 690.6 kW`, `-25.1%`) while automatically widening for volatile spring (`1,161–1,177 kW`).
- Note honest trade-off: `aci_336h_g0_02` recovers coverage by roughly **doubling** daylight interval width on `2107` autumn (`103–116 → 236–255 kW`).

---

## 4. Workstream D — Multi-Site & Cross-Site Zero-Shot Transfer (`GFS`, Capacity-Factor Normalized)

| Target Site | Model | RMSE (kW) | nMAE% | R² | Skill vs Naive | Bias (kW) |
|---|---|---:|---:|---:|---:|---:|
| **`9068` (CO, `4,738 kW`, 1-axis tracker, 7.5-mo test)** | `seasonal_naive_24h` | `612.08` | `5.73%` | `0.6711` | `0.0000` | `-4.69` |
| | `history_only_ridge_within` | `512.59` | `5.86%` | `0.7693` | `+0.1625` | `+31.74` |
| | **`nwp_ridge_within_9068`** | **`432.75`** | **`4.65%`** | **`0.8356`** | **`+0.2930`** | `-21.97` |
| | `regime_moe_within_9068` | `455.41` | `4.86%` | `0.8179` | `+0.2560` | `-73.96` |
| | `regime_gated_nwp_naive_9068` | `439.58` | `4.66%` | `0.8304` | `+0.2818` | `-27.36` |
| | **`zero_shot_transfer_from_2107_CA`** | **`474.98`** | `5.20%` | `0.8019` | **`+0.2240`** | **`-2.62`** |
| **`2107` (CA, `893 kW`, fixed `25° S`, Autumn test)** | `seasonal_naive_24h` | `85.40` | `3.45%` | `0.8384` | `0.0000` | `+1.41` |
| | `history_only_ridge_within` | `73.88` | `3.58%` | `0.8790` | `+0.1346` | `+5.56` |
| | **`nwp_ridge_within_2107`** | **`65.69`** | **`3.26%`** | **`0.9043`** | **`+0.2305`** | `-7.96` |
| | `zero_shot_transfer_from_9068_CO` | `83.03` | `4.87%` | `0.8472` | `+0.0274` | `+15.64` |

- **Strong asymmetric transfer:** `2107 (CA) → 9068 (CO)` zero-shot captured **`76.5%` of within-site NWP skill (`+0.224 / +0.293`)** and beat Site 2's own history-only model (`475 vs 513 kW`) across **`5.3×` scale, different climate (`Csa → Bsk`), and different mounting (`fixed → 1-axis tracker`)**! Conversely, `9068 (CO) → 2107 (CA)` captured only **`11.9%`** (`+0.027 / +0.231`), showing strong asymmetry when transferring tracker data onto a fixed-tilt autumn array.
- **Seasonal breakdown on `9068`:** `regime_gated_nwp_naive_9068` led both `autumn` (`382.1 vs 398.4 kW`) and `winter` (`395.9 vs 412.1 kW`), while `regime_moe_within_9068` led `spring` (`477.8 vs 496.3 kW`) but suffered heavy autumn negative bias (`-133.7 kW`).

---

## 5. Workstream E — Site 2 Dispatch Robustness (`PVDAQ 9068`, `5 MWh / 1.25 MW / 2.5 MW exp`, `1,152h` Contiguous Winter `2024-11-20 → 2025-01-07`)

| Strategy (`Oracle = $40,182.83`, `violations = 0`) | Net ($) | Regret ($) | Δ vs Naive ($) | `wx p` (`Holm adjP`) | Circ `L=7` 95% CI ($) | `ac1` |
|---|---:|---:|---:|---|---:|---:|
| **`seasonal_naive_24h`** | **`$39,313.59`** | **`$869.24`** | `REF` | — | — | — |
| `nwp_ridge_within_9068` | `$39,110.07` | `$1,072.76` | `-$203.52` | `0.2246 (0.6737)` | `[-545.8, +80.6]` | `-0.030` |
| `regime_gated_nwp_naive_9068` | `$39,086.72` | `$1,096.11` | `-$226.87` | `0.3962 (0.7925)` | `[-500.6, -13.2]` | `-0.011` |
| `zero_shot_transfer_from_2107_CA` | `$39,068.96` | `$1,113.87` | `-$244.63` | `0.4481 (0.7925)` | `[-549.8, -14.8]` | `+0.053` |

**Consistent second-site conclusion:** Even on a completely independent `4.7 MW` Colorado single-axis tracker in winter, horizontal NWP Ridge still **failed to beat `seasonal_naive_24h`** in MILP dispatch economics (`-$204` to `-$245`, `0` Holm-significant wins). Better RMSE (`+29.3%` skill) and calibrated ACI intervals (`89.7%` daylight!) do **not** automatically translate into higher rolling-horizon dispatch profit.

---

## 6. Limitations & Final Phase 6D Verdict
- **Limitations:** `N = 2` US Western sites (`2107` fixed-tilt CA, `9068` single-axis tracker CO — no rooftop/tropical/humid site yet); Page-Hinkley thresholds unnormalized across scale; `PVDAQ 9068` dispatch tested on horizontal NWP without tracker-axis backtracking transposition; no physical IoT hardware deployment.
- **Final Recommendation (unchanged & now cross-site verified):**
  - **Promote `aci_336h_g0_02` (ACI)** as the **preferred experimental/research uncertainty calibration method** (`4 / 4` calibrated within `±3 pp` daylight vs `0 / 4` static).
  - **Retain `seasonal_naive_24h` as operational dispatch fallback** and leave **live Track B unchanged** until forecast improvements deliver statistically significant **Holm-adjusted economic dispatch wins** across multiple sites, seasons, and storage sizes.
