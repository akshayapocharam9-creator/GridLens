# GridLens Phase 6D Stage 2F — Scale-Invariant Intelligence, Cross-Site Adaptation & Dispatch Reliability Report

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Starting checkpoint:** `checkpoint-phase6d-2e` (`86ddc005a9fd183b06dc154a800ee56869b660bd`)
- **Automated tests:** **`73 / 73` passed** (`0` failed, `0` skipped, `4.78 s`) — includes `7` new Stage 2F tests across [scale_invariant_drift.test.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/tests/scale_invariant_drift.test.js), [cross_site_adaptation.test.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/tests/cross_site_adaptation.test.js), and [dispatch_reliability.test.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/tests/dispatch_reliability.test.js).
- **Benchmark runtime:** `535.67 s` — results in [phase6d_stage2f_results.json](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/phase6d_stage2f_results.json), script [run_phase6d_stage2f_benchmark.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/scripts/run_phase6d_stage2f_benchmark.js), methodology [PHASE6D_STAGE2F_METHODOLOGY.md](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/docs/PHASE6D_STAGE2F_METHODOLOGY.md).
- **Preservation:** Zero changes to `driftMonitor.js`, `adaptiveCalibration.js`, `solarPhysics.js`, `forecasting.js`, `lpOptimizer.js`, live Track B, original SIP archive, or any Phase 5–6D Stage 2E benchmark artifact.

---

## 1. Workstream A — Scale-Invariant Drift Detection (**RESOLVED**)

### A1. Exact `1 MW / 5 MW / 10 MW` Scale Invariance
On identical relative signals (`σ = 4% DC`, `+8% DC` shift at `t = 100`):

| Plant Capacity | Legacy Raw-kW PH Alarms | `tabular_cusum` (Ep / FirstIdx) | `normalized_ph` (Ep / FirstIdx) | `ewma` (Ep) | `rolling_scale_ratio` (Ep) |
|---:|---:|---:|---:|---:|---:|
| `1,000 kW` (`1 MW`) | `52` | **`1` / `102`** | **`1` / `104`** | **`1`** | **`1`** |
| `5,000 kW` (`5 MW`) | `166` | **`1` / `102`** | **`1` / `104`** | **`1`** | **`1`** |
| `10,000 kW` (`10 MW`) | `202` (`3.88×`) | **`1` / `102`** | **`1` / `104`** | **`1`** | **`1`** |

### A2. Monte Carlo Detector Stress Benchmark (`50` trials/scenario, `5 MW` reference)

| Scenario | Legacy PH (`1 → 10 MW`) | `normalized_ph` (FP / Det / Delay) | `tabular_cusum` (FP / Det / Delay) | `ewma` (FP / Det / Delay) | `rolling_scale_ratio` (FP / Det / Delay) |
|---|---|---|---|---|---|
| `stationary_iid` | `23.16 → 229.0` (`9.89×`) | **`0.08`** / — / — | `0.18` / — / — | `0.32` / — / — | **`0.00`** / — / — |
| `abrupt_plus_1sigma` | `36.56 → 235.4` (`6.44×`) | `0.02` / **`100%`** / `13` | `0.08` / **`100%`** / **`10`** | `0.06` / `96%` / `12` | `0.00` / `16%`* / `133` |
| `abrupt_plus_2sigma` | `62.10 → 250.6` (`4.03×`) | `0.04` / **`98%`** / `6` | `0.14` / `94%` / **`3`** | `0.22` / `92%` / `5` | `0.00` / **`100%`** / `24` |
| `gradual_ramp_to_2sigma` | `54.66 → 245.3` (`4.49×`) | `0.02` / **`100%`** / `47` | `0.08` / **`100%`** / `42` | `0.12` / **`100%`** / **`40`** | `0.00` / **`100%`** / `92` |
| `variance_inflation_2_5x` | `67.02 → 253.3` (`3.78×`) | `0.00` / **`100%`** / `26` | `0.08` / **`100%`** / **`8`** | `0.18` / **`100%`** / `24` | `0.00` / **`100%`** / `19` |

*\*`rolling_scale_ratio` requires `1.75×` total RMS; a `+1σ` mean shift yields $\sqrt{1^2+1^2} = 1.414\times$, so it intentionally targets variance inflation and large shifts with `0.00` false alarms.*

### A3. Real-World Multi-Site Alarm Reduction (Deduplicated Episodes vs Legacy Alarms)

| Real Site (`GFS`) | Legacy Raw-kW PH | `standardized_baseline` (`PH / CUSUM / EWMA / SR`) | `robust_rolling_mad` (`PH / CUSUM / EWMA / SR`) | Feature Shift (`irr PSI / tmp PSI`) | Residual `RMSE` Ratio |
|---|---:|---|---|---|---:|
| **`PVDAQ 2107`** (`893 kW`) | `135` | **`17 / 26 / 8 / 4`** | **`5 / 6 / 5 / 1`** (`−96%` EWMA/SR) | `major_shift` (`0.9119 / 0.2605`) | **`1.986×`** |
| **`PVDAQ 9068`** (`4,738 kW`) | **`2,243`** | **`10 / 30 / 19 / 0`** (`−99.6%` PH!) | `50 / 50 / 13 / 1` | `major_shift` (`0.1549 / 0.5433`) | `0.745×` *(shrank!)* |

**Takeaway:** `standardized_baseline` + `normalized_page_hinkley` / `ewma` + `rolling_scale_ratio` completely eliminates the plant-scale explosion and cleanly separates **feature-distribution drift** from **prediction-error drift**.

---

## 2. Workstream B — Cross-Site Adaptation & Asymmetry Root Cause (**EXPLAINED & ADAPTED**)

### B1. Physical Root Cause of Asymmetric Transfer (`PVDAQ 2107` Fixed vs `PVDAQ 9068` Single-Axis Tracker)

| Partition / Site | Mount | `AC/DC` Ratio | Daylight Mean CF | **Shoulder `CF / GHI` (`2°–20°`)** | Midday `CF / GHI` (`>40°`) | Daylight Temp |
|---|---|---:|---:|---:|---:|---:|
| `2107` train (`CA`) | Fixed `25° S` | `0.7892` | `0.4030` | **`0.5390`** | `0.7533` | `24.41°C` |
| `2107` test (`CA`, autumn) | Fixed `25° S` | `0.7892` | `0.3714` | `0.8959` | `0.8181` | `25.22°C` |
| `9068` train (`CO`) | **1-axis tracker** | `0.8062` | `0.4295` | **`1.2301` (`2.28×`!)** | `0.8129` | `16.68°C` |
| `9068` test (`CO`, autumn–spring) | **1-axis tracker** | `0.8062` | `0.3549` | **`1.3366`** | `0.7505` | `9.01°C` |

**Exact algebraic shift drivers:**
- `9068 → 2107`: **`doy_sin` (`z = -3.414`, `Δbias = -0.0455`)**, `temp_norm` (`z = +0.900`, `Δbias = +0.0260`), `sin_elev` (`z = -0.199`, `Δbias = -0.0146`), `lag24_cf` (`z = -0.188`, `Δbias = -0.0084`).
- `2107 → 9068`: `ghi_inst_kwm2` (`z = -0.412`, `Δbias = -0.1358`), `ghi_x_temp` (`z = -0.582`, `Δbias = +0.0625`), `temp_norm` (`z = -1.900`, `Δbias = -0.0557`), `doy_cos` (`z = +2.382`, `Δbias = +0.0466`).

### B2. Transfer Paradigms by Target-Training Budget (RMSE kW / Skill vs Naive; zero target-test leakage)

**Reverse transfer (`9068 CO tracker → 2107 CA fixed`; Naive = `85.37 kW`, Hist-Only = `73.88 kW`, Full Target = `65.69 kW`, `skill = +0.2305`):**
- Zero-shot: DC-norm **`83.03 kW` (`+0.0274`, bias `+15.64 kW`)** | AC-norm `81.67 kW` (`+0.0434`).

| Target Train Budget | `offset_1param` | `affine_2param` | **`prior_anchored_ridge` (`val λ`)** | `target_only_scratch` |
|---|---:|---:|---|---:|
| `7d` (`168h`) | `84.40` | `89.34` | **`70.11 kW` (`skill = +0.1788`, `λ=5`)** | `267.99` |
| `14d` (`336h`) | `85.60` | `91.59` | **`69.89 kW` (`skill = +0.1813`, `λ=5`)** | `246.91` |
| `30d` (`720h`) | `87.08` | `92.86` | **`67.27 kW` (`skill = +0.2121`, `λ=1`)** | `125.03` |
| `60d` (`1,440h`) | `86.57` | `91.44` | **`65.94 kW` (`skill = +0.2276`, `98.7%` of full!)** | `82.78` |
| `full_target_train` | `80.91` | `83.01` | `65.77 kW` (`+0.2296`, `λ=20`) | **`65.69`** |

**Breakthrough:** Scalar `offset_1param` and `affine_2param` **failed completely** (`84.4–92.9 kW`), proving the asymmetry is a **seasonal + covariate-slope shift** rather than a simple gain/offset mismatch. **Prior-anchored Ridge recovered `77.6%` of full-data skill in just `7 days` and `98.7%` in `60 days`**, outperforming scratch training by **`3.8×`** at `7 days` and beating full history-only immediately!

**Forward transfer (`2107 CA fixed → 9068 CO tracker`; Naive = `612.07 kW`, Hist-Only = `512.59 kW`, Full Target = `432.75 kW`, `skill = +0.2930`):**
- Zero-shot: DC-norm **`474.98 kW` (`+0.2240`, bias `-2.62 kW`)** | AC-norm `478.45 kW` (`+0.2183`).

| Target Train Budget *(tail of Jan–Jul)* | `offset_1param` | `affine_2param` | `prior_anchored_ridge` (`val λ`) | `target_only_scratch` |
|---|---:|---:|---|---:|
| `7d` (`168h`, late Jul) | `595.49` | `622.54` | `607.69` (`+0.0072`, `λ=500`) | `1,283.28` |
| `14d` (`336h`, Jul) | `546.32` | `555.51` | `482.98` (`+0.2109`, `λ=50`) | `1,107.81` |
| `30d` (`720h`, Jul) | `554.71` | `566.03` | `648.39` (`-0.0593`, `λ=20`) | `2,365.97` |
| `60d` (`1,440h`, Jun–Jul) | `549.72` | `556.05` | `567.61` (`+0.0726`, `λ=50`) | `666.46` |
| `full_target_train` | `487.05` | `478.46` | **`432.57 kW` (`+0.2933`, `λ=1`)** | `432.75` |

**Honest seasonal-representativeness warning:** Adapting on a short **mid-summer-only tail** (`Jun–Jul`) degraded zero-shot transfer evaluated across **Autumn–Winter–Spring** (`475 → 483–648 kW`). Fine-tuning requires seasonally representative target data — otherwise zero-shot transfer should be kept!

---

## 3. Workstream C — Dispatch Reliability & Decision-Focused Diagnostics (**EXPLAINED**)

All runs use unchanged HiGHS MILP (`lpOptimizer.js`), `1,152h` (`48` paired UTC days), `$0.01/day` deadband, and Holm-Bonferroni across `6` comparisons per scenario.

### C1. `pvdaq_2107_ref_1mwh` (`1 MWh / 250 kW / 500 kW exp`, `Oracle = $13,083.49`, `violations = 0`)
| Strategy | Net ($) | Regret ($) | Δ vs Naive ($) | `wx p` (`Holm adjP`) | Peak Bias / Skill |
|---|---:|---:|---:|---|---|
| **`seasonal_naive_24h`** | **`$12,931.24`** | **`$152.25`** | `REF` | — | — |
| `aci_uncertainty_gated_blend` | `$12,908.04` | `$175.45` | **`-$23.20`** *(−79% loss!)* | `0.0019 (0.0019)*` | `+5.54 kW / +0.0183` |
| `causal_rolling_bias_corrected` | `$12,836.91` | `$246.58` | `-$94.33` | `0.0002 (0.0005)*` | `+14.57 kW / +0.1229` |
| `nwp_ridge_point` | `$12,821.39` | `$262.10` | `-$109.85` | `0.00004 (0.0001)*` | `+9.59 kW / +0.2237` |
| `tariff_weighted_nwp_ridge` | `$12,795.89` | `$287.60` | `-$135.35` | `0.00001 (0.00003)*` | `+9.12 kW / +0.2210` |
| `aci_lower_hedge_025` | `$12,783.67` | `$299.82` | `-$147.57` | `0.00001 (0.00003)*` | `-7.58 kW / +0.0881` |
| `aci_lower_hedge_050` | `$12,740.74` | `$342.75` | `-$190.50` | `0.000004 (0.00002)*` | `-19.38 kW / -0.1921` |

*\*All 6 candidates were statistically significant **losses** vs naive.*

### C2. `pvdaq_2107_bess_2mwh` (`2 MWh / 500 kW / 500 kW exp`, `Oracle = $16,790.60`, `violations = 3–5`†)
| Strategy | Net ($) | Regret ($) | Δ vs Naive ($) | `wx p` (`Holm adjP`) | `corr(twAdv, Δ$)` |
|---|---:|---:|---:|---|---:|
| **`causal_rolling_bias_corrected`** | **`$16,448.37`** | **`$342.23`** | `+$139.90` | `0.4461 (1.0)` | **`+0.7597`** |
| `nwp_ridge_point` | `$16,442.32` | `$348.28` | `+$133.85` | `0.5534 (1.0)` | **`+0.7379`** |
| `tariff_weighted_nwp_ridge` | `$16,394.25` | `$396.35` | `+$85.78` | `0.9020 (1.0)` | **`+0.7369`** |
| `aci_uncertainty_gated_blend` | `$16,330.26` | `$460.34` | `+$21.79` | `0.7127 (1.0)` | `+0.5861` |
| `seasonal_naive_24h` | `$16,308.47` | `$482.13` | `REF` | — | — |
| `aci_lower_hedge_025` | `$16,063.57` | `$727.03` | `-$244.90` | `0.0142 (0.0712)` | — |
| `aci_lower_hedge_050` | `$15,718.15` | `$1,072.45` | `-$590.32` | `0.00001 (0.00003)*` | `+0.6392` |

*†Realized-dispatch safety note: `3–5` export-cap violations occurred because `500 kW` discharge power equals the `500 kW` export cap; when realized solar exceeds forecast, open-loop discharge triggers export overrun unless clipped by a real-time curtailment/headroom guard (as in Phase 6B-r2's live validator).*

### C3. `pvdaq_9068_ref_5mwh` (`5 MWh / 1.25 MW / 2.5 MW exp`, Winter `2024-11-20 → 2025-01-07`, `Oracle = $40,182.83`, `violations = 0`)
| Strategy | Net ($) | Regret ($) | Δ vs Naive ($) | `wx p` (`Holm adjP`) | **Peak Bias / Skill** |
|---|---:|---:|---:|---|---|
| **`aci_lower_hedge_050`** | **`$39,410.02`** | **`$772.81`** | **`+$96.43`** | `0.3459 (1.0)` | **`-10.40 kW / -0.0881`** |
| `seasonal_naive_24h` | `$39,313.59` | `$869.24` | `REF` | — | — |
| `aci_lower_hedge_025` | `$39,308.89` | `$873.94` | `-$4.70` | `0.7002 (1.0)` | `+6.77 kW / -0.4634` |
| `aci_uncertainty_gated_blend` | `$39,263.26` | `$919.57` | `-$50.33` | `0.8710 (1.0)` | `+21.93 kW / -1.2562` |
| `causal_rolling_bias_corrected` | `$39,149.00` | `$1,033.83` | `-$164.59` | `0.3223 (1.0)` | `+34.54 kW / -2.6243` |
| `tariff_weighted_nwp_ridge` | `$39,131.91` | `$1,050.92` | `-$181.68` | `0.2549 (1.0)` | `+35.87 kW / -2.8138` |
| `nwp_ridge_point` | `$39,110.07` | `$1,072.76` | `-$203.52` | `0.2246 (1.0)` | **`+44.96 kW / -3.1780`** |

### Why Forecasts Have Not Yet Delivered Significant Dispatch Wins
1. **Peak-hour error misalignment (Site 2 winter):** During Colorado winter dusk (`16:00–21:00` local), `nwp_ridge_point` over-predicted near-zero solar by **`+44.96 kW`** (`pkSkill = -3.178`, **`4.2×` worse than naive!**). Hedging with `aci_lower_hedge_050` knocked that out (`pkSkill = -0.088`) and flipped dispatch by **`+$299.95`** (`-$203.52 → +$96.43`), whereas the exact same hedge **crashed** `PVDAQ 2107` (`-$590.32` significant loss on `2 MWh`)!
2. **Tariff-weighted error governs dispatch value on storage-rich sites:** On `pvdaq_2107_bess_2mwh`, `corr(tariff-weighted MSE advantage, Δ$)` reached **`+0.74` to `+0.76`** (`r² ≈ 0.54–0.58`), substantially exceeding unweighted RMSE advantage (`+0.57` to `+0.60`).
3. **Zero Holm-significant wins:** No candidate beat `seasonal_naive_24h` significantly (`adjP < 0.05`) in any of the `3` scenarios.

---

## 4. Operational Recommendation
- **Promote `scaleInvariantDrift.js`** (`standardized_baseline` + deduplicated `normalized_page_hinkley` / `ewma` / `rolling_scale_ratio`) to replace fixed-kW monitoring for multi-scale fleets.
- **Adopt `fitPriorAnchoredRidge`** when onboarding new sites with `7–60` days of **seasonally representative** target data (`98.7%` of full-data skill in `60d` on `9068 → 2107`); retain zero-shot transfer if target data spans only one extreme season.
- **Retain `seasonal_naive_24h` as operational dispatch fallback** and leave **live Track B unchanged** until a unified, site-safe forecast achieves Holm-significant economic dispatch wins across multiple sites and seasons.
