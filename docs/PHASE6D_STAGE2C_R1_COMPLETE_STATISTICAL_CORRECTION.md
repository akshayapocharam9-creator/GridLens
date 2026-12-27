# GridLens Phase 6D Stage 2C-r1 — Complete Statistical Correction (Verified Daily-Delta Replay)

- **Status:** **`COMPLETE`** (supersedes the partial-status blocker in [PHASE6D_STAGE2C_R1_STATISTICAL_CORRECTION.md](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/docs/PHASE6D_STAGE2C_R1_STATISTICAL_CORRECTION.md), which is preserved intact)
- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Preserved baseline:** Commit `53cf0ef` (`tag: checkpoint-phase6d-2c`), **100% untouched byte-for-byte**. No modifications to `solarPhysics.js`, `forecasting.js`, `lpOptimizer.js`, live Track B, original Stage 2C JSON/report, or any earlier Phase 5–6D Stage 2B artifact.
- **Completed Deliverables:**
  - Recovered daily deltas: [phase6d_stage2c_r1_daily_deltas.json](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/phase6d_stage2c_r1_daily_deltas.json) (`87` comparisons × `48` UTC daily blocks, unrounded + rounded separated)
  - Complete statistical results: [phase6d_stage2c_r1_complete_statistical_results.json](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/phase6d_stage2c_r1_complete_statistical_results.json)
  - Export-only replay script: [export_phase6d_stage2c_r1_daily_deltas.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/scripts/export_phase6d_stage2c_r1_daily_deltas.js)
  - Statistical library & tests: [stage2c_r1_stats_lib.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/scripts/lib/stage2c_r1_stats_lib.js), [stage2c_r1_stats.test.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/tests/stage2c_r1_stats.test.js)
  - Statistical runner: [complete_phase6d_stage2c_r1_stats.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/scripts/complete_phase6d_stage2c_r1_stats.js)

---

## 1. Raw-Delta Recovery & Exact Replay Parity

1. **Prior temp-file check:** Confirmed `0` remaining `gridlens`/`stage2c` artifacts in `os.tmpdir()`, and `0` arrays of length ≥ 10 inside `phase6d_stage2c_robustness_results.json`.
2. **Deterministic export-only replay:** Replayed the exact `runRollingHorizonDispatch` loop using unchanged `solveDispatchHorizon` + `stepBatteryState` + `DEFAULT_PHYSICS_PARAMS.battery.selfDischargePerHour` (`0.00015`) across all 12 cases (`746.25 s`, 6 workers), recording **both unrounded MILP-flow hourly/daily deltas** and **rounded 2-decimal `timeline`-derived deltas**.
3. **Exact parity achieved:** **`81 / 81` strategies matched Stage 2C (`53cf0ef`) identically — `max |netValueUsd diff| = $0.00`**, `curtailmentKwh diff = 0.00`, `endSocPct diff = 0.00`.
4. **Daily-block integrity:** All `87` comparisons contain exactly `48` consecutive, unique, non-overlapping 24-hour UTC blocks (`2024-09-15T05:00Z → 2024-11-02T04:00Z`); final 2-hour tail (`2024-11-02T05:00Z..06:00Z`) stored separately (`$0.00` on every comparison).

---

## 2. Actual Numerical Precision & Deadband Justification

Across all **`4,176` unrounded daily-delta observations** (`87 × 48`):

| Magnitude Bucket (`|Δ|`, USD/day) | Count | Share |
|---|---:|---:|
| `<= $1e-6` | `98` | `2.3%` |
| `($1e-6, $1e-3]` | `357` | `8.5%` |
| `($1e-3, $1e-2]` | `649` | `15.5%` |
| `($1e-2, $0.06]` | `112` | `2.7%` |
| **`> $0.06`** | **`2,960`** | **`70.9%`** |

- Observed max `|unrounded − rounded|` daily difference: **`$0.006876 / day`** (`power_500kw / physics_isotropic_ecmwf_ifs025`, day `14`: `-0.410324` vs `-0.4172`), well below the theoretical worst-case `$0.0548/day` bound.
- **Primary tolerance chosen:** **`$0.01 / day` applied to UNROUNDED MILP-flow daily deltas**, exceeding HiGHS `mip_rel_gap = 1e-6` (~`$0.0004/day`) by `> 20×` and cleanly separating the `1,104` (`26.4%`) sub-cent noise entries from real economic differences. Identical tolerance applied to both Wilcoxon signed-rank and exact Sign Test. Sensitivity verified at `$0.001` and `$0.06 / day` — **`$0.01` and `$0.06` produced identical `(n, z, p)` on all tested flagged rows (`export_600kw`, `power_125kw`, `ref_phase6c/physics_ridge_hd_icon_seamless`)!**

---

## 3. Corrected Wilcoxon & Sign-Test Results (All Artifacts Resolved)

| Case / Strategy | Total Δ ($) | Old Stage 2C `wx` (`1e-9`) | **Corrected `wx` (`$0.01` unrounded)** | **Exact Sign (`$0.01`)** | Classification |
|---|---:|---|---|---|---|
| `export_600kw` (all 5 strategies) | `-$1.51` to `-$2.41` | `n=40–48`, `z=-4.67..-5.05`, **`p=0.0000`** *(spurious)* | **`n=3–4, z=null, p=null`** (`too_few_nonzero_pairs`) | `n=3–4, p=0.625–1.000` | **Economically indistinguishable from zero** |
| `power_125kw / raw_ghi_ridge_ecmwf` | `-$7.08` | `n=35`, **`z=+3.80, p=0.0001`** *(flipped sign!)* | **`n=6, z=+0.3145, p=0.7532`** | `4W/2L, p=0.6875` | **Inconclusive / non-significant** |
| `power_125kw / physics_ridge_hd_ecmwf` | `-$7.08` | `n=35`, **`z=+3.80, p=0.0001`** *(flipped sign!)* | **`n=6, z=+0.3145, p=0.7532`** | `4W/2L, p=0.6875` | **Inconclusive / non-significant** |
| `power_125kw / physics_isotropic_ecmwf` | `-$41.14` | `n=47, z=-0.74, p=0.4577` | `n=23, z=-2.5244, rawP=0.0116` (`adjP=0.3940`) | `6W/17L, rawP=0.0347` | Raw negative; **fails Holm** |
| `power_125kw / physics_hay_davies_ecmwf` | `-$58.58` | `n=47, z=-1.33, p=0.1850` | `n=25, z=-2.7849, rawP=0.0054` (`adjP=0.1874`) | `6W/19L, rawP=0.0146` | Raw negative; **fails Holm** |
| `ref_phase6c / physics_ridge_hd_icon` | `+$34.15` | `n=48, z=+1.75, p=0.0803` | `n=32, z=+2.2626, rawP=0.0237` (**`adjP=0.4259`**) | `23W/9L, rawP=0.0201` (**`adjP=0.3611`**) | Mild positive; **fails Holm** |

---

## 4. Holm-Bonferroni Family-Wise Results (Pre-Defined Families, Unchanged)

| Family (`m` tests) | Classification | Wilcoxon Survivors (`p_adj < 0.05`) | Sign-Test Survivors (`p_adj < 0.05`) | Key Outcome |
|---|---|---:|---:|---|
| **Family A** (`ref_phase6c` vs. `seasonal_naive_24h`, `m=21`) | `PRIMARY` | **`3 / 21`** (`wxValid=21`) | **`3 / 21`** | **Only the 3 `raw_ghi_ridge` losses survive** (`wx p_adj <= 0.001026`, `sg p_adj <= 0.002147`). **`0 / 18` physics models survive.** |
| **Family B** (`ref_phase6c` physics vs. matching `raw_ghi_ridge`, `m=18`) | `PRIMARY` | **`18 / 18`** (`wxValid=18`) | **`18 / 18`** | **Every physics model beats matching `raw_ghi_ridge`** (`wx max p_adj = 0.000018`, `sg max p_adj = 0.000066`). |
| **Family C** (`11` sensitivity cases vs. `seasonal_naive_24h`, `m=48`) | `EXPLORATORY` | **`8 / 43`** (`5` excl. `n<6`) | **`7 / 48`** | `6` `raw_ghi_ridge_ecmwf` losses + **`bess_2000kwh` `physics_hay_davies_ecmwf` (`-$323.73`, `wx adjP=0.0009`, `sg adjP=0.0301`)** + **`bess_2000kwh` `physics_isotropic_ecmwf` (`-$256.08`, `wx adjP=0.0037`)**. **Zero physics-informed *wins* survive Holm.** |

**Five excluded Family C Wilcoxon comparisons (`n < 6`, normal approx omitted, `rawP = null, adjustedP = null`):**
All five come from `export_600kw` (`44–45 / 48` days inside `±$0.01/day`): `raw_ghi_ridge_ecmwf_ifs025` (`n=3, -$1.51`), `physics_isotropic_ecmwf_ifs025` (`n=4, -$2.39`), `physics_hay_davies_ecmwf_ifs025` (`n=4, -$2.41`), `physics_ridge_hd_ecmwf_ifs025` (`n=4, -$2.16`), and `physics_hay_davies_icon_seamless` (`n=3, -$1.93`). Exact Sign Tests remain reported for all five (`p = 0.625–1.000`).

---

## 5. Moving-Block Bootstrap Robustness (`L = 3, 5, 7`, Non-Circular vs. Circular, `10,000` Resamples, `seed = 20261227`)

| Case / Strategy (Δ vs. Naive, `lag-1 ac1`) | Non-Circular `L=3 / L=5 / L=7` 95% CI ($) | Circular `L=3 / L=5 / L=7` 95% CI ($) | Edge-Sensitivity Takeaway |
|---|---|---|---|
| `ref / physics_ridge_hd_icon` (`+$34.15`, `ac1=-0.038`) | `[-12, 83]` / `[-10, 85]` / `[-12, 78]` | `[-12, 82]` / `[-14, 80]` / `[-17, 79]` | **All 6 cross `$0`** |
| `ref / physics_hay_davies_icon` (`+$33.79`, `ac1=-0.033`) | `[-15, 88]` / `[-13, 91]` / `[-11, 83]` | `[-15, 85]` / `[-20, 85]` / `[-22, 82]` | **All 6 cross `$0`** |
| `ref / physics_hay_davies_ecmwf` (`+$22.68`, `ac1=+0.019`) | `[-23, 77]` / `[-22, 81]` / `[-22, 73]` | `[-24, 74]` / `[-28, 74]` / `[-30, 71]` | **All 6 cross `$0`** |
| `export_400kw / physics_ridge_hd_ecmwf` (`+$106.96`, `ac1=-0.118`) | `[+5, 239]` / `[+22, 239]` / `[+22, 222]` | **`[-5, 231]` / `[-5, 223]` / `[-1, 211]`** | **Circular CIs cross `$0`!** |
| `power_500kw / physics_hay_davies_ecmwf` (`+$166.12`, `ac1=-0.071`) | `[+16, 365]` / `[+30, 357]` / `[+26, 335]` | `[+2, 351]` / `[+15, 338]` / `[+25, 323]` | All 6 `> $0` |
| `tariff_steep_tou / physics_hay_davies_ecmwf` (`+$76.19`, `ac1=-0.115`) | `[+20, 150]` / `[+28, 151]` / `[+30, 137]` | `[+16, 145]` / `[+18, 143]` / `[+22, 135]` | All 6 `> $0` |
| **`bess_2000kwh / physics_hay_davies_ecmwf`** (`-$323.73`, **`ac1=-0.322`**) | `[-457, -205]` / `[-471, -214]` / `[-481, -212]` | `[-450, -201]` / `[-453, -193]` / `[-461, -186]` | **All 6 `< $0`** |
| **`bess_2000kwh / physics_isotropic_ecmwf`** (`-$256.08`, **`ac1=-0.354`**) | `[-381, -143]` / `[-392, -150]` / `[-400, -147]` | `[-378, -139]` / `[-377, -134]` / `[-382, -129]` | **All 6 `< $0`** |
| `bess_2000kwh / physics_ridge_hd_ecmwf` (`-$75.33`, **`ac1=-0.476`**) | `[-165, -1]` / `[-164, -9]` / `[-166, -13]` | **`[-159, +2]` / `[-153, +3]` / `[-156, +4]`** | **Circular CIs cross `$0`!** |

**Stateful-dispatch & autocorrelation finding:** `bess_2000kwh` exhibits **strong negative lag-1 autocorrelation (`ac1 = -0.322` to `-0.476`)** caused by `2,000 kWh` battery SoC carryover across midnight. The 48 daily blocks are **NOT independent i.i.d. observations**. All moving-block bootstrap intervals above should be interpreted strictly as **sensitivity analyses of paired daily differences — NOT proof of independent observations or full stateful dispatch uncertainty** — because resampling daily deltas preserves only short-range within-block dependence and cannot reproduce rolling-horizon dispatch trajectories under reordered days.

---

## 6. Verification & Final Interpretation
- **Focused stats unit tests ([stage2c_r1_stats.test.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/tests/stage2c_r1_stats.test.js)):** `4 / 4` passed (`deadband`, `all-zero`, `small-n`, `mid-ranks & tie variance correction`, `Holm monotonicity & null exclusion`, `circular vs non-circular deterministic MBB`).
- **Full Node test suite:** **`56 / 56` passed** (`4.33 s`).
- **Preservation:** `git diff 53cf0ef` on all Phase 5–6D Stage 2C artifacts, `lpOptimizer.js`, `solarPhysics.js`, and `forecasting.js` is **EMPTY**; original SIP archive SHA-256 matches `energy.project/frontend/` byte-for-byte; `data/raw/` remains git-ignored.
- **Final scientific verdict (unchanged):** Retain `seasonal_naive_24h` as operational fallback (**`D` + `A`**); keep physics-informed transposition for experimental NWP research (**`B`**), replacing `raw_ghi_ridge`. **Zero** physics-informed *wins* over `seasonal_naive_24h` survive Holm-Bonferroni correction across the entire study, whereas **`bess_2000kwh` `physics_hay_davies_ecmwf` (`-$323.73`) and `physics_isotropic_ecmwf` (`-$256.08`)** survive as **statistically significant, economically meaningful losses**.
