# GridLens Phase 6D Stage 2D — Regime-Aware Solar Forecasting & Battery Dispatch Intelligence

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Starting checkpoint:** `352b8b9` (`checkpoint-phase6d-2c-r1`, `56 / 56` tests passing)
- **Scope:** Strictly offline research modules, benchmark, and validation. **Zero modifications** to `solarPhysics.js`, `forecasting.js`, `lpOptimizer.js`, live Track B, original SIP archive, or any Phase 5–6D Stage 2C-r1 benchmark artifact.
- **Deliverables:**
  - Regime engine: [solarRegimes.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/solarRegimes.js)
  - Regime-aware forecasting module: [regimeForecasting.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/regimeForecasting.js)
  - Integrated benchmark & results: [run_phase6d_stage2d_benchmark.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/scripts/run_phase6d_stage2d_benchmark.js), [phase6d_stage2d_regime_results.json](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/phase6d_stage2d_regime_results.json)
  - Methodology: [PHASE6D_STAGE2D_METHODOLOGY.md](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/docs/PHASE6D_STAGE2D_METHODOLOGY.md)
  - New tests: [solar_regimes.test.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/tests/solar_regimes.test.js), [stage2d_validation.test.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/tests/stage2d_validation.test.js)

---

## 1. Executive Summary — What Stage 2D Discovered

1. **Exact mechanism of the Stage 2C `bess_2000kwh` reversal uncovered:** At `2,000 kWh`, `export_limited` dispatch regret is **`$0.00`** (battery absorbs surplus), while **`rapid_ramp` regret surged to `$176.01–$251.74` for physics-informed models vs. `$11.01` for `seasonal_naive_24h`**. Decision sign-flips vs. Oracle were **`0` on every strategy in all 4 cases** — losses came strictly from charging *timing/magnitude* under positive ramp & clear-sky bias (`+9.6 to +17.5 kW` ramp, `+51 to +52 kW` clear sky).
2. **Cross-season drift broke both Mixture-of-Experts and nominal 90% conformal intervals:** Validation (`Jul 30 – Sep 15`, late summer) RMSE (`27–41 kW`) **doubled** on held-out autumn test (`Sep 15 – Nov 02`, `62–85 kW`). `regime_moe_ridge_hd_24h` won validation (`28.86 vs 32.01 kW` ECMWF) but **overfit out-of-season** (`65.73 vs 62.67 kW`). Nominal `90%` conformal intervals **undercovered** on autumn daylight (`70.4%`, **`42.2%` in `low_generation`**).
3. **`regime_gated_hd_naive_24h` moderated downside risk across regimes:** Validation-only blending achieved the **lowest overall GFS RMSE/MAE (`64.75 / 26.20 kW`)** and halved `bess_2000kwh` loss on ICON (`-$118.65 → -$56.30`) and trimmed ECMWF (`-$75.33 → -$57.93`) while keeping `ref_phase6c` (`+$16.71`) and `export_400kw` (`+$73.16`) positive on ICON.
4. **Hard `100 kWh` reserve severely degraded dispatch value everywhere** (`-$506.84` ref, `-$413.11` export-400, `-$78.75` bess-2000, `-$16.36` power-125 — surviving Global Holm-36 as significant *losses* in 3 of 4 cases) by stranding usable evening-peak energy (`0.00%` hours at floor SoC).
5. **Statistical verdict unchanged:** **ZERO** physics-informed, MoE, or regime-gated strategies achieved a Holm-Bonferroni (`m = 36`) significant *win* over `seasonal_naive_24h` across the 4 dispatch cases. Live Track B stays unchanged.

---

## 2. Workstream A — Operating Regime Distributions (Purged 3-Way Splits)

- **Train:** `2024-03-07T00:00Z → 2024-07-29T03:00Z` (`3,460` hrs; train-calibrated AC ceiling `704.80 kW`)
- **Validation (late summer):** `2024-07-30T04:00Z → 2024-09-15T04:00Z` (`1,129` hrs)
- **Test (autumn, contiguous):** `2024-09-15T05:00Z → 2024-11-02T06:00Z` (`1,154` hrs; `276` forecast-error-sensitive hours)

| Retrospective Regime (Eval Only) | Validation Hrs (`n = 1,129`) | Test Hrs (`n = 1,154`) |
|---|---:|---:|
| `night` | `502` | `611` |
| `rapid_ramp` | `191` | `206` |
| `export_limited` (`>= 500 kW`) | `190` | `140` |
| `low_generation` | `127` | `109` |
| `clear_sky` | `42` | `36` |
| `high_generation` (`>= 446.5 kW`) | `33` | `27` |
| `partly_cloudy` | `40` | `20` |
| `cloudy` | `4` *(tiny!)* | `5` *(tiny!)* |

*Note: `cloudy` has only `4–5` non-ramp daylight hours in val/test, which justifies using the coarser 4-bucket `causal_forecast_time` router (`low_generation`, `cloudy_or_ramp`, `high_output_or_export_prone`, `clear_or_partly_cloudy`) for modeling.*

---

## 3. Workstream B — Forecasting & Uncertainty Results

### Autumn Held-Out Test (`n = 1,154` Hours, All 3 NWP Centers)
| Model | Strategy | RMSE (kW) | MAE (kW) | Bias (kW) | `>500 kW` F1 / Recall | Late-Summer Val RMSE |
|---|---|---:|---:|---:|---|---:|
| *Common* | `persistence_1h_ref` *(1h diag.)* | `82.42` | `47.86` | `0.00` | `0.650 / 0.650` | — |
| *Common* | `seasonal_naive_24h` | `85.37` | `30.63` | `+1.73` | `0.777 / 0.786` | `41.06` |
| *Common* | `history_only_ridge_24h` | `73.88` | `31.99` | `+5.56` | `0.712 / 0.671` | — |
| `gfs_seamless` | `raw_ghi_ridge_24h` | `65.76` | `28.70` | `-9.38` | `0.598 / 0.457` | — |
| `gfs_seamless` | `physics_ridge_iso_24h` | `65.27` | `26.95` | **`+0.28`** | `0.765 / 0.743` | — |
| `gfs_seamless` | `physics_ridge_hd_24h` | `65.17` | `26.89` | `+1.28` | `0.764 / 0.750` | — |
| `gfs_seamless` | `regime_moe_ridge_hd_24h` | `75.33` | `30.95` | `-6.16` | `0.675 / 0.586` | — |
| `gfs_seamless` | **`regime_gated_hd_naive_24h`** | **`64.75`** | **`26.20`** | `+2.18` | **`0.772 / 0.750`** | — |
| `icon_seamless` | `raw_ghi_ridge_24h` | **`63.38`** | **`26.90`** | `-8.90` | `0.682 / 0.536` | `32.99` |
| `icon_seamless` | `physics_ridge_iso_24h` | `65.32` | `28.33` | `+7.32` | `0.780 / 0.786` | `36.36` |
| `icon_seamless` | `physics_ridge_hd_24h` | `65.53` | `28.42` | `+8.50` | `0.785 / 0.793` | `36.32` |
| `icon_seamless` | `regime_moe_ridge_hd_24h` | `71.36` | `29.49` | `+5.19` | **`0.793 / 0.779`** | `32.96` |
| `icon_seamless` | `regime_gated_hd_naive_24h` | `66.38` | `27.33` | `+6.28` | `0.773 / 0.764` | **`32.22`** |
| `ecmwf_ifs025` | `raw_ghi_ridge_24h` | `62.56` | `26.46` | `-8.31` | `0.632 / 0.471` | **`27.13`** |
| `ecmwf_ifs025` | **`physics_ridge_iso_24h`** | **`62.27`** | **`26.28`** | **`+2.45`** | `0.772 / 0.750` | `31.80` |
| `ecmwf_ifs025` | `physics_ridge_hd_24h` | `62.67` | `26.48` | `+4.22` | **`0.797 / 0.800`** | `32.01` |
| `ecmwf_ifs025` | `regime_moe_ridge_hd_24h` | `65.73` | `26.56` | `+3.25` | `0.727 / 0.686` | `28.86` |
| `ecmwf_ifs025` | `regime_gated_hd_naive_24h` | `65.05` | `26.57` | `+3.32` | `0.763 / 0.757` | `30.27` |

### Regime-Specific Test RMSE (`ECMWF`, kW) — Where Physics Wins vs. Loses
- **Physics wins big on high-output regimes:** `export_limited` (`n=140`): **`74.54`** (`HD`) vs `104.07` (`raw_ghi`) & `122.76` (`naive`); `high_generation` (`n=27`): **`57.98`** vs `68.54` & `121.19`.
- **Physics loses on clear-sky & low-gen:** `clear_sky` (`n=36`): `73.54` (`bias +52.02 kW`!) vs `raw_ghi 55.30` (`-6.02`); `low_generation` (`n=109`): `155.37` (`+44.38`) vs `raw_ghi 138.00` (`+53.38`).

### Nominal `90%` Conformal Interval Undercoverage (Autumn Test)
- **Overall PICP / mean width:** `GFS`: `80.85% / 48.67 kW` (global), `79.90% / 48.08 kW` (regime-HD), `76.69% / 38.92 kW` (regime-MoE) · `ICON`: `79.12% / 54.44`, `80.24% / 58.79`, `76.00% / 44.54` · `ECMWF`: `81.28% / 52.14`, `80.50% / 53.09`, `78.51% / 46.81`.
- **ECMWF daylight breakdown (`regimeConditionalHd`):** `low_generation`: **`42.22%`** (`57.92 kW`), `clear_or_partly_cloudy`: **`59.32%`** (`184.78 kW`), `cloudy_or_ramp`: **`70.71%`** (`97.34 kW`), `high_output_or_export_prone`: **`75.00%`** (`122.45 kW`). Overall `globalHd` daylight PICP was **`70.35%`** (masked by `night = 91.0%`). **Do NOT advertise `90%` calibrated coverage across seasonal shifts.**

---

## 4. Workstream C & D — Dispatch Decision Intelligence & Holm-36 Evaluation

All `4` dispatch cases executed **`274,200` causal horizon checks each (`1,096,800` total), `0` export/import violations, `0` solver failures, `0` decision sign-flips vs. Oracle**, and `soc16 = 94.2%–95.0%`.

| Case (`Oracle`) | Strategy | Net ($) | Regret ($) | Δ vs Naive ($) | `wx p` (`Holm-9 adjP`) | Circ `L=7` 95% CI ($) | `ac1` |
|---|---|---:|---:|---:|---|---:|---:|
| **`ref_phase6c`** (`$13,086.29`) | `seasonal_naive_24h` | `12,934.03` | `152.26` | `REF` | — | — | — |
| | `raw_ghi_ridge_ecmwf` | `12,812.95` | `273.34` | **`-121.08`** | `8e-6 (6.4e-5)`* | `[-212.2, -42.2]` | `+0.520` |
| | `physics_ridge_hd_icon` | **`12,968.18`** | **`118.11`** | **`+34.15`** | `0.0237 (0.1656)` | `[-16.7, +78.8]` | `-0.038` |
| | `regime_gated_hd_naive_icon` | `12,950.74` | `135.55` | `+16.71` | `0.3505 (1.0000)` | `[-32.7, +64.7]` | `+0.127` |
| | `physics_ridge_hd_ecmwf` | `12,939.27` | `147.02` | `+5.24` | `0.8441 (1.0000)` | `[-57.7, +60.7]` | `+0.101` |
| | `physics_ridge_hd_reserve100` | `12,427.19` | `659.10` | **`-506.84`** | `<1e-6 (<1e-6)`* | `[-625.1, -435.3]` | `+0.300` |
| **`bess_2000kwh`** (`$15,408.68`) | `seasonal_naive_24h` | `15,274.95` | `133.73` | `REF` | — | — | — |
| | `raw_ghi_ridge_ecmwf` | **`15,277.55`** | **`131.13`** | `+2.60` | `0.7974 (0.9177)` | `[-65.5, +59.3]` | `-0.582` |
| | `regime_moe_ridge_hd_ecmwf` | `15,239.04` | `169.64` | `-35.91` | `0.4588 (0.9177)` | `[-119.7, +46.4]` | `-0.381` |
| | `regime_gated_hd_naive_icon` | `15,218.65` | `190.03` | `-56.30` | `0.1477 (0.5909)` | `[-115.6, +5.7]` | `-0.459` |
| | `regime_gated_hd_naive_ecmwf` | `15,217.02` | `191.66` | `-57.93` | `0.0427 (0.2836)` | `[-115.4, -0.9]` | `-0.537` |
| | `physics_ridge_hd_ecmwf` | `15,199.62` | `209.06` | `-75.33` | `0.0405 (0.2836)` | `[-155.6, +3.9]` | `-0.476` |
| | `physics_ridge_hd_icon` | `15,156.30` | `252.38` | `-118.65` | `0.0145 (0.1306)` | `[-219.1, -14.8]` | `-0.410` |
| **`export_400kw`** (`$13,022.93`) | `seasonal_naive_24h` | `12,666.91` | `356.02` | `REF` | — | — | — |
| | `raw_ghi_ridge_ecmwf` | `12,455.59` | `567.34` | **`-211.32`** | `0.0001 (0.0009)`* | `[-370.5, -70.5]` | `+0.271` |
| | **`physics_ridge_hd_icon`** | **`12,826.22`** | **`196.71`** | **`+159.31`** | `0.0087 (0.0608)` | **`[+79.7, +242.3]`** | `-0.190` |
| | `physics_ridge_hd_ecmwf` | `12,773.86` | `249.07` | `+106.95` | `0.1967 (0.9835)` | `[-0.8, +211.2]` | `-0.118` |
| | `regime_gated_hd_naive_icon` | `12,740.07` | `282.86` | `+73.16` | `0.0435 (0.2610)` | `[+0.3, +145.4]` | `-0.121` |
| | `physics_ridge_hd_reserve100` | `12,253.80` | `769.13` | **`-413.11`** | `<1e-6 (<1e-6)`* | `[-560.4, -300.4]` | `-0.018` |
| **`power_125kw`** (`$12,426.29`) | `seasonal_naive_24h` | `12,417.69` | `8.60` | `REF` | — | — | — |
| | All non-reserve strategies | `12,409.96–12,410.61` | `15.68–16.33` | `-7.08 to -7.73` | `>= 0.753 (1.000)` | `[-30.2, +8.9]` | `-0.494` |
| | `physics_ridge_hd_reserve100` | `12,401.33` | `24.96` | **`-16.36`** | `5e-6 (4.5e-5)`* | `[-32.7, +1.1]` | `-0.518` |

*\* Survives **Global Holm-36** (`p_adj < 0.05`) — **all 5 Global Holm-36 survivors are LOSSES.** Bootstrap CIs are sensitivity analyses of paired daily differences, not proof of independent observations or full stateful dispatch uncertainty.*

---

## 5. Limitations, Blockers & Recommendation
- **Single site & partial year:** Findings come solely from `PVDAQ System 2107` (Arbuckle, CA) with `test = Sep–Nov 2024`; winter and multi-site climates remain untested.
- **No physical IoT deployment:** All results use historical meter data + archived NWP + offline MILP simulation.
- **Small `cloudy` sample size:** Only `4–5` non-ramp `cloudy` hours exist in validation/test.
- **Remaining blocker to operational promotion:** Until **cross-seasonally calibrated conformal intervals** and **bias-corrected ramp forecasts** demonstrate statistically significant **Holm-adjusted wins** across multiple sites/seasons AND battery sizes (including `2,000 kWh`), **retain `seasonal_naive_24h` as operational fallback, replace `raw_ghi_ridge` with physics-informed models in research benchmarks, and leave live Track B unchanged**.
