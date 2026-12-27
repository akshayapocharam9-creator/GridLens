# GridLens Phase 6D Stage 2C-r1 — Statistical Correction (Partial; Blocked on Unpersisted Daily Vectors)

- **Status:** **`PARTIAL_BLOCKED_ON_MISSING_RAW_DAILY_DELTAS`**
- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Preserved baseline:** Commit `53cf0ef` (`tag: checkpoint-phase6d-2c`), **100% untouched**. No prior Phase 5–6D Stage 2C report, JSON, test, `solarPhysics.js`, `forecasting.js`, or `lpOptimizer.js` file was modified, and **the 12-case MILP benchmark was NOT rerun**.
- **Artifacts added:**
  - Read-only post-processor: [run_phase6d_stage2c_r1_stats.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/scripts/run_phase6d_stage2c_r1_stats.js)
  - Versioned results JSON: [phase6d_stage2c_r1_stats_results.json](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/phase6d_stage2c_r1_stats_results.json)

---

## 1. Exact Data Blocker Identified

Inspection of [phase6d_stage2c_robustness_results.json](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/phase6d_stage2c_robustness_results.json) (`346,181` bytes) confirmed **zero arrays of length ≥ 10 exist anywhere in the file**. Only aggregate summaries (`n`, `sum`, `mean`, `std`, `median`, `p05`, `p95`, `min`, `max`, counts, test outputs) were persisted; temporary per-case worker JSONs were deleted when Stage 2C exited (`fs.rmSync(tmpDir)`).

| Stage 2C-r1 Objective | Status | Exact Reason |
|---|---|---|
| **1a. Numerical precision & zero-difference tolerance analysis** | **DONE** | Derived analytically from `lpOptimizer.js` `round(x, 2)` + tariff schedules |
| **1b. Exact Wilcoxon recalculation with harmonized tolerance** | **BLOCKED** | Mathematically requires unpersisted 48-element `dailyDeltas` vectors |
| **2. Holm-Bonferroni correction across complete families** | **DONE** | Exact step-down FWER adjustment computed from persisted Stage 2C raw `p`-values |
| **3a. Non-circular 3/5/7-day MBB edge-block & truncation analysis** | **DONE** | Exact analytical inclusion weights & stateful-dispatch caveat |
| **3b. Empirical `L = 5` and `L = 7` day block-bootstrap CIs** | **BLOCKED** | Mathematically requires unpersisted 48-element `dailyDeltas` vectors |

*No missing daily vectors were approximated or fabricated, and the expensive 12-case MILP benchmark was NOT rerun.*

---

## 2. Numerical Precision & Defensible Zero-Difference Tolerance

`runRollingHorizonDispatch` rounds `gridExportKw`, `gridImportKw`, `batteryKw`, and `curtailmentKw` to **2 decimal places** (`±0.005 kW` per variable per hour). For a **paired daily difference** (`cand - ref`, 24 hours), the theoretical worst-case accumulated rounding bound is `0.01 × Σ_{h=0..23}(exportRate + importRate + degCost + curtPen)`:

| Tariff Configuration | Worst-Case Single-Run Daily Rounding | Worst-Case **Paired-Diff** Daily Rounding |
|---|---:|---:|
| `ca_tou` (`ref_phase6c`, `export_*`, `bess_*`, `power_*`, `soc_*`) | `$0.0244 / day` | **`$0.0488 / day`** |
| `flat_0_08` (`tariff_flat_0_08`) | `$0.0258 / day` | **`$0.0516 / day`** |
| `steep_tou` (`tariff_steep_tou`) | `$0.0272 / day` | **`$0.0544 / day`** |
| `tariff_high_deg` (`deg = $0.04/kWh`) | `$0.0274 / day` | **`$0.0548 / day`** |

- **Why `$0.01 / day` is NOT strictly sufficient for `timeline`-derived diffs:** A `$0.01` deadband is **4.9×–5.5× smaller** than the theoretical worst-case 24-hour rounding bound (even before HiGHS `mip_rel_gap = 1e-6`, `~$0.0003–$0.001/day`).
- **Recommended harmonized tolerances once unrounded `dailyDeltas` are persisted:**
  - From **unrounded** MILP flows (`costs` before `round(x, 2)`): `$0.01 / day` (comfortably above `mip_rel_gap = 1e-6` noise while preserving genuine small differences).
  - From **2-decimal `timeline`** flows: at least **`$0.06 / day`** (above the `$0.0548` worst-case bound), reported alongside a sensitivity check at `$0.01` and `$0.10 / day`.
- **Sub-cent artifact audit (`subCentNoiseFlags` in JSON):** Stage 2C-r1 explicitly flags both **`DIRECTION_REVERSAL_FROM_SUBCENT_NOISE`** rows (`power_125kw`: `raw_ghi_ridge_ecmwf` and `physics_ridge_hd_ecmwf`, `totalDelta = -$7.07`, `42/48` days inside `±$0.01`, yet `wx z = +3.8038, p = 0.0001`) plus the `export_600kw` spurious negative Wilcoxon rows (`44–45/48` days inside `±$0.01`, yet `wx z = -4.67..-5.05, p = 0.0000`).

---

## 3. Holm-Bonferroni Multiple-Comparison Corrections (Exact, Complete Families)

Because Stage 2C raw `p`-values rounded `< 0.00005` to `0` at 4 decimals, `holmBonferroni()` substitutes the **conservative upper bound `0.00005`** whenever `rawP === 0` (`rawWasRoundedZero: true`). **Zero tests were selectively pruned.** Sign-test adjusted `p`-values are shown as the **tie-safe inference** until raw `dailyDeltas` allow Wilcoxon recalculation.

| Family (Classification) | `m` Tests | Sign Test Survivors (`p_adj < 0.05`) | Key Findings After Holm-Bonferroni |
|---|---:|---:|---|
| **Family A — `ref_phase6c` vs. `seasonal_naive_24h`** (`PRIMARY`) | `21` | **`3 / 21`** | **Only the 3 `raw_ghi_ridge` losses survive:** GFS (`-$120.25`, `p_adj = 0.0011`), ICON (`-$110.45`, `0.0019`), ECMWF (`-$121.06`, `0.0011`). **0 / 18 physics models survive** (`physics_ridge_hd_icon`: raw `0.0201` → **`p_adj = 0.3618`**). |
| **Family B — `ref_phase6c` physics vs. matching `raw_ghi_ridge`** (`PRIMARY`) | `18` | **`18 / 18`** | **All 18 physics-informed variants survive** (`+$83.80` to `+$144.61`, `p_adj <= 0.0009`). |
| **Family C — 11 sensitivity cases vs. `seasonal_naive_24h`** (`EXPLORATORY`) | `48` | **`7 / 48`** | **Survivors (all losses vs. naive):** `6` `raw_ghi_ridge_ecmwf` cases (`export_400kw` `0.0043`, `bess_500kwh` / `soc_*` / `tariff_steep_tou` / `tariff_high_deg` `0.0024`) + **`bess_2000kwh` `physics_hay_davies_ecmwf` (`-$323.71`, raw `0.0007` → `p_adj = 0.0294`)**. **Lost significance after Holm:** `bess_2000kwh` `physics_isotropic_ecmwf` (`0.0021 → 0.0861`), `power_500kw` `raw_ghi_ridge_ecmwf` (`0.0021 → 0.0861`), `power_125kw` `physics_hay_davies_ecmwf` (`0.0146 → 0.5694`), `power_125kw` `physics_isotropic_ecmwf` (`0.0347 → 1.0000`). |
| **Global Conservative — All tests combined** (`SENSITIVITY`) | `87` | **`28 / 87`** | Identical `28` survivors (`3` Family A + `18` Family B + `7` Family C). |

*(Full per-comparison raw & adjusted `p`-values for both Sign Test and unrecalculated raw Wilcoxon are stored in [phase6d_stage2c_r1_stats_results.json](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/phase6d_stage2c_r1_stats_results.json).)*

---

## 4. Non-Circular Moving-Block Bootstrap Limitations (`n = 48`)

Analytical inclusion probabilities for each day under uniform non-circular starts (`0 .. n - L`):

| Block Length `L` | Starts (`n - L + 1`) | Divisible into `48`? | Truncated Final Draw | `d=0` / `d=47` Weight | Interior Weight | Edge / Interior Ratio |
|---|---:|---|---|---:|---:|---:|
| **`L = 3` (Stage 2C)** | `46` | Yes (`16 × 3`) | None | `0.02174` | `0.06522` | **`0.3333`** (`1/3×`) |
| `L = 5` (proposed) | `44` | No (`9 × 5 + 3`) | **`3` days** | `0.02273` | `0.11364` | **`0.2000`** (`1/5×`) |
| `L = 7` (proposed) | `42` | No (`6 × 7 + 6`) | **`6` days** | `0.02381` | `0.16667` | **`0.1429`** (`1/7×`) |

- **Additional structural limitations:**
  1. **Edge-block under-sampling** worsens sharply as `L` increases (`1/3×` → `1/7×`!). A **circular** block bootstrap (wrapping `d mod n`) eliminates edge bias.
  2. **Stateful battery caveat:** Even circular block-resampling of paired `dailyDeltas` only preserves short-range autocorrelation inside each block — it **cannot reproduce stateful battery SoC carryover, terminal energy coupling, or rolling-horizon dispatch re-optimization** under reordered days.
  3. **Fixed seed reset:** `blockBootstrapTotalCi` resets `seed = 20261227` for each comparison (deterministic, though resampled day indices are identical across strategies).

---

## 5. How to Unblock the Remaining Two Items (Optional Next Step)

If you want exact harmonized-tolerance Wilcoxon recalculation **and** empirical `L = 3, 5, 7` (circular + non-circular) bootstrap CIs, approve a **single separate export run** writing unrounded 48-element `dailyDeltas` to a new file (without overwriting `phase6d_stage2c_robustness_results.json` or `53cf0ef`). Otherwise, the **existing Holm-corrected conclusion is unchanged**: retain `seasonal_naive_24h` as operational fallback (**`D` + `A`**), use physics-informed transposition for experimental NWP benchmarking instead of `raw_ghi_ridge` (**`B`**), and note that **`bess_2000kwh` `physics_hay_davies_ecmwf` (`-$323.71`, `p_adj = 0.0294`)** is the only physics-vs-naive comparison surviving Holm-Bonferroni correction across the entire study — as a **loss**.
