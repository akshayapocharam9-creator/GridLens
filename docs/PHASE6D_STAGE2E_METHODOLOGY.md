# GridLens Phase 6D Stage 2E — Cross-Site Generalization & Adaptive Forecast Reliability Methodology

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Pre-edit checkpoint:** `checkpoint-pre-phase6d-2e` (`b49badf`, `checkpoint-phase6d-2d`)
- **Objective:** Address the three Stage 2D limitations experimentally:
  1. Cross-season distribution shift (using **both** `PVDAQ 2107` Arbuckle CA and **`PVDAQ 9068` Kersey CO `2024-01 → 2025-04`** covering all 4 seasons!).
  2. Nominal `90%` conformal undercoverage under seasonal shift (static vs. causal rolling residual vs. regime-conditional rolling vs. **Adaptive Conformal Inference [ACI — Gibbs & Candès 2021]**).
  3. Cross-site generalization (**within-site temporal validation**, **bidirectional zero-shot cross-site transfer** using dimensionless **capacity factor `power_kw / dc_capacity_kw`**, and **pooled Leave-One-Site-Out** transfer) + dispatch robustness check using unchanged HiGHS MILP (`lpOptimizer.js`).

---

## 1. Multi-Site Dataset Selection (OEDI Public PVDAQ 2023 Solar Data Prize, DOI `10.25984/1846021`, `CC-BY-4.0`)

| Candidate Site | Location / Climate | DC Capacity | Mount Type | 2024+ NWP-Overlapping Files? | Stage 2E Decision |
|---|---|---|---|---|---|
| **`PVDAQ 2107`** (`FSA_1`) | Arbuckle, CA (`38.996°N, -122.134°W`, `10 m`, `Csa`) | `893.0 kW DC` | Fixed-tilt `25° / 180°S` | Yes (`2024-01 → 2024-11`) | **Site 1 (existing primary)** |
| **`PVDAQ 9068`** (`SR_CO`) | Kersey, CO (`40.386°N, -104.551°W`, `1,407 m`, `Bsk`) | `4,738.0 kW DC` (`3,820 kW AC`) | Single-axis tracker (`azimuth 180°`) | **Yes (`2024-01 → 2025-04`, 16 months!)** | **SELECTED as Site 2** |
| `PVDAQ 2105` (`Maui Ocean Center`) | Maui, HI (`20.884°N, -156.341°W`, `Af`) | `110.0 kW DC` | Fixed (`tilt/azimuth: varies`) | **No** (ends `2023-11-15`) | Excluded (no 2024 overlap + unfixed orientation) |
| `PVDAQ 7333` | OEDI large combiner archive | Multi-file | Combiner CSVs >100 MB/mo | No compact 2024 meter | Excluded (impractical size/format) |
| `PVDAQ 9069` | OEDI per-string archive | Per-string | No compact 2024 meter | No compact 2024 meter | Excluded (impractical size/format) |

**Physical comparability disclosure:** `PVDAQ 2107` is fixed-tilt (`25° S`, California Mediterranean `Csa`), whereas `PVDAQ 9068` is a **5.3× larger single-axis tracker** (`1,407 m`, Colorado semi-arid continental `Bsk`). Cross-site transfer normalizes output to **capacity factor (`CF = max(0, P_ac) / P_dc ∈ [0, 1.05]`)** and uses **solar-geometry + horizontal NWP irradiance (`ghi_instant`, `dni_instant`, `dhi_instant`, `temp`, `cloud`, `wind`) + past `CF` lags + calendar harmonics** — testing genuine cross-climate, cross-scale, **and cross-mounting** transfer without pretending the two sites share identical tracker physics!

---

## 2. Workstream B — Causal Drift Monitoring ([driftMonitor.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/driftMonitor.js))

Three strictly separated signal spaces:
- **Issuance-time covariate shift (`computeIssuanceInputShift`):** `PSI` on forecast irradiance/temperature + `TVD` on causal forecast-time regime frequencies (zero target observations!).
- **Past-residual drift (`computeCausalResidualDrift`):** Rolling bias/RMSE ratio + two-sided **Page-Hinkley** change-point detector classifying `sudden_shift` vs. `gradual_drift` + temperature-stratified yield shift (strictly past hours `<= originMs - 1h`).
- **Retrospective summary (`computeRetrospectiveShiftSummary`):** Post-hoc evaluation-only comparison across seasons (`val` vs `test`, `summer` vs `autumn` vs `winter` vs `spring`).

---

## 3. Workstream C — Adaptive Forecast Reliability ([adaptiveCalibration.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/adaptiveCalibration.js))

All causal methods enforce **`revealLagSteps = 24`** (day-ahead operational lag: only residuals from `tau <= t - 24h` update the interval at `t`):
1. `static_split_conformal` *(Stage 2D anchor)*
2. `rolling_global_conformal` (`W ∈ {168h, 336h, 720h}`)
3. `rolling_regime_conformal` (`W = 336h`, `minRegimeSamples = 30`, global rolling fallback)
4. `aci_gibbs_candes` (`W = 336h`, `γ ∈ {0.01, 0.02, 0.05}` — online miscoverage level `α_{t+1} = clamp(α_t + γ(α_target − err_{t−24}), 0.005, 0.50)`)

Evaluated by **PICP**, **mean width (kW)**, **Winkler score** (proper scoring rule), and explicit **`honestCoverageLabel`** (never claiming `90%` reliability when daylight PICP deviates by `> 3 pp`).

---

## 4. Workstream D & E — Generalization & Dispatch Robustness

- **Within-site temporal validation** on **both** `PVDAQ 2107` (autumn test, `3` NWP models) and **`PVDAQ 9068`** (`16`-month span → **Autumn 2024 + Winter 2024–25 + Early Spring 2025 held-out test!**).
- **Bidirectional cross-site transfer (capacity-factor normalized, zero target-site training!):**
  - Train on `PVDAQ 2107 (CA)` → Zero-shot evaluate on `PVDAQ 9068 (CO)`
  - Train on `PVDAQ 9068 (CO)` → Zero-shot evaluate on `PVDAQ 2107 (CA)`
  - Compare against within-site trained model and `seasonal_naive_24h`!
- **Dispatch robustness (`PVDAQ 2107` ref & `export_400kw` + `PVDAQ 9068` scaled 5× BESS `5 MWh / 1.25 MW / 2.65 MW exp`):**
  - Tests whether **adaptive uncertainty-aware** dispatch (soft reserve proportional to adaptive interval width vs. zero reserve vs. static hard `100 kWh` reserve) improves over `seasonal_naive_24h` under unchanged HiGHS MILP (`lpOptimizer.js`).
  - Evaluated with harmonized `$0.01/day` Wilcoxon + exact Sign Test + Holm-Bonferroni + circular `L = 7` block-bootstrap sensitivity CIs + `ac1`!
