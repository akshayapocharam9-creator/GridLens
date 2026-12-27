# GridLens Phase 6D Stage 2C — Dispatch Robustness, Model Selection & Promotion Assessment

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Starting commit / tag:** `9501b12` (`checkpoint-phase6d-2b`)
- **Stage 2C scope:** Independent verification of Stage 2B artifacts, 3-model transposition comparison (`isotropic`, `hay_davies`, independent `Open-Meteo GTI_instant`), forecast model comparison (excluding `trailing_pr` from promotion), **12-case Track A dispatch robustness matrix** using the unchanged Phase 6C-r1 MILP (`lpOptimizer.js`), formal paired statistical tests & concentration metrics, and explicit promotion recommendation. **Live Track B optimizer and `solarPhysics.js` were NOT modified.**
- **Artifacts:**
  - Robustness script: [run_phase6d_stage2c_robustness.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/scripts/run_phase6d_stage2c_robustness.js)
  - Results JSON: [phase6d_stage2c_robustness_results.json](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/phase6d_stage2c_robustness_results.json)
  - Stage 2B baseline (preserved unchanged): [phase6d_solar_physics_results.json](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/phase6d_solar_physics_results.json)

---

## 1. Stage 2B Artifact Verification & Terminology Correction

All Stage 2B metrics were verified directly against `data/benchmarks/phase6d_solar_physics_results.json` (no discrepancy found):
- Contiguous `1,154`-hour timeline (`2024-09-15T05:00Z → 2024-11-02T06:00Z`, `gapCount = 0`), `383,880` causal horizon checks, `0` violations, exact `$0.00` parity vs. Phase 6C-r1 (`seasonal_naive_24h = $12,934.03`, `oracle = $13,086.29`).
- Stage 2C also passed **`2,221,020` causal horizon checks with `0` violations, `0` solver failures, and `valid = true` across every strategy in all 12 cases** (`1,068.23 s` across 6 parallel Node workers).

### Explicit Terminology Distinction
In Stage 2B, the `>500 kW` threshold was loosely labeled `clipping500Kw`. In Stage 2C and going forward:
- **Inverter AC clipping:** DC-to-AC saturation at the inverter ceiling (`662.4 kW` listed nominal / `704.80 kW` train-calibrated).
- **Grid export limitation:** Interconnection export cap (`500 kW` reference; `400/600 kW` sensitivity). **`>500 kW` events are high-output / grid export-limit events — NOT inverter clipping.**
- **Battery power limitation:** Charge/discharge rate ceiling (`250 kW` reference; `125/500 kW` sensitivity).
- **Battery energy limitation:** Usable SoC/capacity range (`15%–95%` of `1,000 kWh` reference; `500/2,000 kWh` sensitivity).

---

## 2. Transposition Model Comparison (All 3 NWP Centers)

Held-out test window (`n = 526` daylight hours; `113` obs POA missing, `515` night excluded, `0` incomplete NWP):

| Model | Method | POA MAE (W/m²) | POA RMSE (W/m²) | POA Bias (W/m²) | Oct Bias (W/m²) | `30–45°` Elev Bias (W/m²) | Ref `>500 kW` Event F1 | Ref Dispatch vs Naive |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `gfs_seamless` | `isotropic` | `69.26` | `104.54` | **`-1.95`** | `-18.48` | **`-11.26`** | **`0.741`** | `+$2.86` |
| `gfs_seamless` | `hay_davies` | `71.08` | `105.86` | `+14.76` | **`+0.21`** | `+12.28` | `0.738` | **`+$14.56`** |
| `gfs_seamless` | `GTI_instant` *(indep.)* | **`68.48`** | **`104.43`** | **`-0.35`** | `-16.51` | `-11.64` | **`0.741`** | `+$2.31` |
| `icon_seamless` | `isotropic` | `77.82` | `108.24` | **`+10.66`** | **`+5.26`** | **`-5.86`** | **`0.773`** | `+$30.69` |
| `icon_seamless` | `hay_davies` | `79.68` | `110.48` | `+26.30` | `+23.48` | `+15.32` | `0.748` | **`+$33.79`** |
| `icon_seamless` | `GTI_instant` *(indep.)* | **`77.04`** | **`108.08`** | `+11.66` | `+6.51` | `-6.25` | **`0.773`** | `+$30.29` |
| `ecmwf_ifs025` | `isotropic` | `76.63` | `98.38` | **`-9.98`** | `-21.12` | `-32.16` | `0.746` | `+$9.50` |
| `ecmwf_ifs025` | `hay_davies` | **`74.05`** | **`97.38`** | `+12.73` | **`+4.00`** | **`-1.21`** | **`0.755`** | **`+$22.68`** |
| `ecmwf_ifs025` | `GTI_instant` *(indep.)* | `77.22` | `98.82` | `-10.25` | `-21.27` | `-32.51` | `0.739` | `+$8.87` |

**Finding:** **No single transposition model wins everywhere.** `isotropic` (and independent `Open-Meteo GTI_instant`, which closely matches it) won POA MAE/RMSE/overall bias on `GFS` and `ICON`. `hay_davies` slightly won POA MAE/RMSE and `30–45°` elevation bias on `ECMWF`, and yielded slightly higher reference-case dispatch value (`+$3–$13`) across all 3 models — **while carrying `+14.6` to `+26.3 W/m²` higher positive bias**, which later hurt large-battery dispatch!

---

## 3. Forecast Model Comparison (`ref_phase6c`, `704.80 kW` Train-Calibrated Ceiling)

`physics_poa_trailing_pr` is **excluded from promotion candidates** after weak Stage 2B performance. Post-clamp training-only additive residual bias corrections were small (`-0.97` to `-1.42 kW`, arising solely from clamping low predictions to `0` since `fitRidgeRegression` already fits an unpenalized intercept `yMean`) and changed RMSE by `<= 0.12 kW`.

| Model | Strategy | RMSE (kW) | MAE (kW) | R² | Skill vs Naive | Bias (kW) | `>500 kW` Export-Limit P / R / F1 | Event Bias (kW) | Ref Dispatch (Δ Naive) |
|---|---|---:|---:|---:|---:|---:|---|---:|---:|
| *Baseline* | `seasonal_naive_24h` | `85.37` | `30.63` | `0.8384` | `0.0000` | `+1.73` | `0.769 / 0.786 / 0.777` | `-44.69` | `$12,934.03` (`$0.00`) |
| `gfs_seamless` | `raw_ghi_ridge` | `65.76` | `28.70` | `0.9042` | `+0.2297` | `-9.38` | `0.865 / 0.457 / 0.598` | `-81.05` | `$12,813.78` (`-$120.25`) |
| `gfs_seamless` | `physics_isotropic` | `73.97` | `35.28` | `0.8787` | `+0.1336` | `+2.23` | `0.746 / 0.736 / 0.741` | `-37.49` | `$12,936.89` (`+$2.86`) |
| `gfs_seamless` | `physics_hay_davies` | `74.31` | `35.40` | `0.8776` | `+0.1296` | `+5.71` | `0.713 / 0.764 / 0.738` | `-27.12` | **`$12,948.59` (`+$14.56`)** |
| `gfs_seamless` | `physics_ridge_iso` | `65.27` | `26.95` | `0.9056` | `+0.2355` | **`+0.28`** | `0.788 / 0.743 / 0.765` | `-38.55` | `$12,897.57` (`-$36.46`) |
| `gfs_seamless` | `physics_ridge_hd` | `65.17` | `26.89` | `0.9059` | `+0.2366` | `+1.28` | `0.778 / 0.750 / 0.764` | `-35.84` | `$12,901.80` (`-$32.23`) |
| `gfs_seamless` | `physics_ridge_hd_bias_corr` | **`65.15`** | **`26.85`** | **`0.9059`** | **`+0.2369`** | `+0.84` | `0.784 / 0.750 /` **`0.766`** | `-36.82` | `$12,900.37` (`-$33.66`) |
| `icon_seamless` | `raw_ghi_ridge` | **`63.38`** | **`26.90`** | **`0.9110`** | **`+0.2576`** | `-8.90` | `0.938 / 0.536 / 0.682` | `-73.81` | `$12,823.57` (`-$110.46`) |
| `icon_seamless` | `physics_isotropic` | `78.75` | `38.90` | `0.8625` | `+0.0776` | `+10.63` | `0.725 / 0.829 / 0.773` | `-19.09` | `$12,964.72` (`+$30.69`) |
| `icon_seamless` | `physics_hay_davies` | `79.94` | `39.44` | `0.8584` | `+0.0637` | `+14.16` | `0.682 / 0.829 / 0.748` | **`-9.58`** | `$12,967.82` (`+$33.79`) |
| `icon_seamless` | `physics_ridge_iso` | `65.32` | `28.33` | `0.9054` | `+0.2349` | `+7.32` | `0.775 / 0.786 / 0.780` | `-21.88` | `$12,962.49` (`+$28.46`) |
| `icon_seamless` | `physics_ridge_hd` | `65.53` | `28.42` | `0.9048` | `+0.2324` | `+8.50` | `0.776 / 0.793 /` **`0.784`** | `-19.33` | **`$12,968.18` (`+$34.15`)** |
| `icon_seamless` | `physics_ridge_hd_bias_corr` | `65.41` | `28.32` | `0.9052` | `+0.2339` | `+8.06` | `0.776 / 0.793 /` **`0.784`** | `-20.30` | `$12,966.81` (`+$32.78`) |
| `ecmwf_ifs025` | `raw_ghi_ridge` | `62.56` | `26.45` | `0.9133` | `+0.2673` | `-8.31` | `0.957 / 0.471 / 0.632` | `-77.17` | `$12,812.95` (`-$121.08`) |
| `ecmwf_ifs025` | `physics_isotropic` | `74.17` | `37.15` | `0.8781` | `+0.1312` | `+5.19` | `0.757 / 0.736 / 0.746` | `-42.99` | `$12,943.53` (`+$9.50`) |
| `ecmwf_ifs025` | `physics_hay_davies` | `75.61` | `37.70` | `0.8733` | `+0.1144` | `+10.28` | `0.721 / 0.793 / 0.755` | **`-28.07`** | **`$12,956.71` (`+$22.68`)** |
| `ecmwf_ifs025` | `physics_ridge_iso` | **`62.27`** | **`26.28`** | **`0.9140`** | **`+0.2706`** | **`+2.45`** | `0.795 / 0.750 / 0.772` | `-36.84` | `$12,922.82` (`-$11.21`) |
| `ecmwf_ifs025` | `physics_ridge_hd` | `62.67` | `26.48` | `0.9129` | `+0.2659` | `+4.22` | `0.794 / 0.800 /` **`0.797`** | `-31.95` | `$12,939.27` (`+$5.24`) |
| `ecmwf_ifs025` | `physics_ridge_hd_bias_corr` | `62.59` | `26.43` | `0.9132` | `+0.2669` | `+3.67` | `0.797 / 0.786 / 0.791` | `-33.16` | `$12,936.63` (`+$2.60`) |

---

## 4. Reference-Case Statistical Robustness (`n = 48` Complete 24h Blocks, 10k Moving-Block Bootstrap `B=3d`)

### A. Physics-Informed vs. Matching `raw_ghi_ridge` — **Decisively Significant**
- **ALL `18 / 18` physics-informed variants across all 3 NWP models** significantly beat matching `raw_ghi_ridge`:
  - Total gain: **`+$83.80` to `+$144.61`** (`Wilcoxon p <= 0.0001`, Sign test `28W/7L` to `32W/0L`, `p <= 0.0005`, bootstrap 95% CI strictly `> $0`, **`P(Δ > 0) = 1.000`**).
  - Broad-based across days: Top-5 days accounted for only **`37.7%–45.4%`** of gross positive daily gains.
- Conversely, `raw_ghi_ridge` was **significantly worse than `seasonal_naive_24h`** (`-$110.46` to `-$121.08`, `Wilcoxon p <= 0.0001`, `3W/31L` to `5W/31L`, CI strictly `< $0`).

### B. Physics-Informed vs. `seasonal_naive_24h` — **NOT Statistically Significant**
| Strategy | Δ vs Naive (USD / %) | Daily W/L | Wilcoxon `p` | Sign `p` | Block-Bootstrap 95% CI (USD) | `P(Δ > 0)` | Top-5 Share of Gross Pos. |
|---|---:|---|---:|---:|---|---:|---:|
| `physics_hay_davies_gfs_seamless` | `+$14.56 (+0.11%)` | `18W/21L` | `0.8375` | `0.7493` | `[-$27.80, +$67.96]` | `0.749` | `69.9%` |
| `physics_ridge_hd_gfs_seamless` | `-$32.23 (-0.25%)` | `15W/17L` | `0.2769` | `0.8601` | `[-$113.61, +$40.72]` | `0.208` | `78.5%` |
| `physics_isotropic_icon_seamless` | `+$30.69 (+0.24%)` | `23W/18L` | `0.3248` | `0.5327` | `[-$17.19, +$83.34]` | `0.895` | `67.9%` |
| `physics_hay_davies_icon_seamless` | `+$33.79 (+0.26%)` | `22W/23L` | `0.3299` | `1.0000` | `[-$14.94, +$87.87]` | `0.912` | `67.3%` |
| `physics_ridge_hd_icon_seamless` | **`+$34.15 (+0.26%)`** | **`23W/9L`** | **`0.0803`** | **`0.0201`** | `[-$12.30, +$83.04]` | `0.923` | `64.8%` |
| `physics_isotropic_ecmwf_ifs025` | `+$9.50 (+0.07%)` | `16W/23L` | `0.2465` | `0.3368` | `[-$40.32, +$65.80]` | `0.665` | `82.8%` |
| `physics_hay_davies_ecmwf_ifs025` | `+$22.68 (+0.17%)` | `19W/23L` | `0.8939` | `0.6440` | `[-$22.69, +$76.95]` | `0.839` | `76.4%` |
| `physics_ridge_hd_ecmwf_ifs025` | `+$5.24 (+0.04%)` | `19W/15L` | `0.9591` | `0.6076` | `[-$45.57, +$61.61]` | `0.607` | `69.7%` |

**No strategy achieves `Wilcoxon p < 0.05` OR a 95% block-bootstrap CI excluding `$0` vs. `seasonal_naive_24h` in the reference case**, and **65–83% of gross positive daily gains are concentrated in just the top 5 days**.

---

## 5. Dispatch Robustness Across 12 Sensitivity Cases (`Δ vs. seasonal_naive_24h`, USD)

| Case (Export-Limit Hrs) | Oracle Headroom | `raw_ghi` ECMWF | `phys_iso` ECMWF | `phys_hd` ECMWF | `phys_ridge_hd` ECMWF | `phys_hd` ICON | Key Regime Finding |
|---|---:|---:|---:|---:|---:|---:|---|
| `ref_phase6c` (`140`) | `+$152.26` | `-$121.08`* | `+$9.50` | `+$22.68` | `+$5.24` | `+$33.79` | Mild gain, CI crosses `$0` |
| `export_400kw` (`243`) | `+$356.02` | `-$211.32`* | `+$39.36` | `+$70.78` | **`+$106.95`†** | `+$57.18` | High curtailment favors physics |
| `export_600kw` (`21`) | `+$21.43` | `-$1.51` | `-$2.39`* | `-$2.41`* | `-$2.16` | `-$1.93`* | Negligible headroom (`~$2`) |
| `bess_500kwh` (`140`) | `+$191.84` | `-$226.68`* | `-$18.45` | `+$19.22` | `-$14.82` | — | Mixed; raw-GHI collapses |
| **`bess_2000kwh` (`140`)** | `+$133.73` | **`+$2.60`** | **`-$256.07`*** | **`-$323.73`*** | **`-$75.33`*** | — | **SEVERE REVERSAL!** |
| **`power_125kw` (`140`)** | `+$8.60` | `-$7.08`* | **`-$41.14`†** | **`-$58.58`†** | `-$7.08`* | — | **SIGN FLIP (power-limited)!** |
| `power_500kw` (`140`) | `+$459.84` | `-$61.90`* | `+$141.45` | **`+$166.12`†** | **`+$154.51`†** | — | High-power export-limit win |
| `soc_init20_term80` (`140`) | `+$152.27` | `-$121.07`* | `+$9.56` | `+$22.73` | `+$5.25` | — | Mirrors `ref_phase6c` |
| `soc_init80_term20` (`140`) | `+$152.27` | `-$122.94`* | `+$6.87` | `+$20.54` | `+$3.65` | — | Mirrors `ref_phase6c` |
| `tariff_flat_0_08` (`140`) | `+$422.89` | `-$2.01` | `+$36.79` | `+$28.70` | `+$46.47` | `-$60.68` | Pure curtailment noisy across NWP |
| `tariff_steep_tou` (`140`) | `+$171.35` | `-$144.18`* | **`+$65.45`†** | **`+$76.19`†** | `+$34.42` | **`+$78.68`†** | Steep ToU rewards peak timing |
| `tariff_high_deg` (`140`) | `+$152.70` | `-$124.63`* | `+$5.97` | `+$20.13` | `+$2.98` | — | Mirrors `ref_phase6c` |

*\* Wilcoxon `p < 0.05` (significantly worse than naive where negative). † 95% moving-block bootstrap CI strictly `> $0` (or `< $0` on `power_125kw`!), noting Wilcoxon `p` was still `> 0.05` for those non-negative cases.*

### Critical Regime Failure Mode Discovered
- In **export-constrained, high-power, or steep-ToU regimes** (`export_400kw`, `power_500kw`, `tariff_steep_tou`), physics-informed forecasting beat `seasonal_naive_24h` by `+$34` to `+$166` (and beat `raw_ghi_ridge` decisively everywhere).
- **In large-storage (`bess_2000kwh`) and power-limited (`power_125kw`) regimes, the sign reversed sharply:**
  - At `bess_2000kwh` (`390 kWh` curtailed vs `8,917 kWh` unstored), **`physics_hay_davies_ecmwf` lost `-$323.73` (`-2.12%`, `Wilcoxon p < 0.0001`, `12W/36L`, CI `[-$457.4, -$205.3]`)**, **`physics_isotropic_ecmwf` lost `-$256.07` (`p = 0.0001`)**, and even **`physics_ridge_hd_ecmwf` lost `-$75.33` (`p = 0.0423`, CI `[-$164.7, -$0.9]`)**, because positive irradiance bias caused over-conservative dispatch when export-limit events were nearly absent!
  - At `power_125kw`, `physics_hay_davies_ecmwf` lost `-$58.58` (CI `[-$106.5, -$19.9]`) and `physics_isotropic_ecmwf` lost `-$41.14` (CI `[-$81.4, -$8.5]`).

---

## 6. Explicit Promotion Recommendation

- **Operational Default Decision: `D` (Defer promotion to operational default) + `A` (Retain existing `seasonal_naive_24h` operational fallback).**
  - **Why:** Against `seasonal_naive_24h`, **no** physics-informed model achieves `Wilcoxon p < 0.05` or a 95% block-bootstrap CI excluding `$0` in the reference case (`+$5` to `+$34`, top-5 days drive `65–83%` of positive gains), AND **pure physics models suffer severe statistically significant losses (`-$256` to `-$324`) when battery capacity grows to `2,000 kWh`**.
- **Experimental / Benchmark Role: `B` (Retain physics-informed transposition for experimental research and clearly labeled NWP-benchmark comparisons — NEVER as an automatic live Track B default).**
  - **Replace `raw_ghi_ridge` in NWP research benchmarks:** Every physics-informed model beat `raw_ghi_ridge` with **`p <= 0.0001`** (`+$84` to `+$145`), decisively confirming horizontal-GHI-to-AC Ridge is scientifically broken for tilted PV arrays.
  - **Do NOT select Hay-Davies over Isotropic automatically:** Keep both reported; `isotropic` matches independent `Open-Meteo GTI_instant` closely and has lower positive bias (reducing large-BESS losses from `-$324` to `-$256`), while `physics_ridge_hd` leads `>500 kW` export-limit F1 (`0.764–0.797`) and cuts large-BESS loss from `-$324` to `-$75`.
- **Live Track B Optimizer (`lpOptimizer.js`):** **Unchanged.** Do not enable physics-informed NWP dispatch in Track B without (1) explicit multi-site, multi-season validation (including spring/summer/winter), (2) explicit bias-aware or storage-regime validation across battery sizes, and (3) user-configured verified `tiltDeg` / `azimuthDeg` / `acCapacityKw` per asset.
