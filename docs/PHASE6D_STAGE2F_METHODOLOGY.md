# GridLens Phase 6D Stage 2F — Scale-Invariant Intelligence, Cross-Site Adaptation & Dispatch Reliability Methodology

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Starting checkpoint:** `checkpoint-phase6d-2e` (`86ddc005a9fd183b06dc154a800ee56869b660bd`)
- **Preservation rules:** Zero modifications to `driftMonitor.js`, `adaptiveCalibration.js`, `solarPhysics.js`, `forecasting.js`, `lpOptimizer.js`, live Track B optimizer, original SIP archive, or any Phase 5–6D Stage 2E benchmark artifact. All raw datasets remain git-ignored under `data/raw/`.

---

## 1. Workstream A — Scale-Invariant Causal Drift Detection ([scaleInvariantDrift.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/scaleInvariantDrift.js))

### Audit of Stage 2E `driftMonitor.js`
Three structural defects caused `2,243` alarms on `4.7 MW PVDAQ 9068`:
1. **Unnormalized raw kW thresholds:** `delta = 5.0 kW` and `lambda = 120.0 kW` scaled with plant capacity (`1 MW → 10 MW` blew up alarms `3.8–9.9×`!).
2. **Immediate alarm re-triggering & expanding mean:** Resetting Page-Hinkley accumulators to `0` after each alarm with no cooldown/recovery state machine emitted repeated alarms for the same unresolved drift episode.
3. **Non-causal sudden/gradual classification:** Dividing jump magnitude by `std(vals)` used the full future array rather than strictly past baseline variance.

### Implemented Architecture
- **Five explicit normalization modes** (`raw_kw` legacy anchor, `capacity_normalized`, `standardized_baseline`, `robust_rolling_mad` [strictly past `< i` window], and `adaptive_regime_standardized` with global fallback).
- **Four strictly causal detectors** sharing a **4-state episode lifecycle** (`normal → warning → confirmed_drift → recovering → normal`) with cooldown/recovery hysteresis (no duplicate alarms for unresolved episodes):
  - `normalized_page_hinkley` (`delta = 0.25σ`, `lambdaWarning = 6.0σ`, `lambdaConfirmed = 12.0σ`)
  - `tabular_cusum` (Page 1954: `k = 0.5σ`, `hWarning = 4.0σ`, `hConfirmed = 6.0σ`)
  - `ewma_control_chart` (Roberts 1959: `α = 0.05`, `L_warn = 2.5`, `L_conf = 3.0`, exact finite-sample variance)
  - `rolling_scale_ratio` (`W = 48`, `warn = 1.40×`, `confirm = 1.75×`, `recover = 1.25×` — targets zero-mean variance inflation)
- **Strict SPC default thresholds** — never tuned on held-out test sets.
- **Signal-space separation:** Issuance-time `featureDistributionDrift` (dimensionless PSI/TVD) reported separately from past-residual `predictionErrorDrift` and capacity-normalized specific yield `(P/P_dc)/(POA/1000)`.
- **Missing data & causality:** Non-finite observations skipped without corrupting state or counting as recovery; exact prefix invariance verified by automated test.

---

## 2. Workstream B — Cross-Site Adaptation & Asymmetry Decomposition ([crossSiteAdaptation.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/crossSiteAdaptation.js))

Evaluates both transfer directions between **`PVDAQ 2107` (Arbuckle, CA, `893 kW DC`, fixed `25° S`, `Csa`)** and **`PVDAQ 9068` (Kersey, CO, `4,738 kW DC`, single-axis tracker, `Bsk`)** using identical dimensionless `15`-feature capacity-factor vectors (`GFS` Previous Runs, nominal `24h` lead):

1. **Source-site zero-shot transfer** (comparing DC-capacity normalization `P_ac / P_dc` vs AC-ceiling normalization `P_ac / P_ac_nominal`).
2. **Target-site history-only baseline** (no NWP).
3. **1-parameter offset calibration** (`y_src + b`).
4. **2-parameter shrinkage affine calibration** (`a * y_src + b`, regularizing `(a - 1)` with `λ_slope = 2.0`).
5. **Prior-anchored residual Ridge fine-tuning:**
   $$\min_{\Delta b, \Delta w} \sum_{i=1}^{K} \left(y_i - \left[\hat{y}_{\text{src}}(x_i) + \Delta b + \Delta w^\top z_i\right]\right)^2 + \lambda \|\Delta w\|_2^2$$
   in the source model's standardized coordinate frame $z_i = (x_i - \mu_{\text{src}})/\sigma_{\text{src}}$ across target-training budgets $K \in \{7\text{d}, 14\text{d}, 30\text{d}, 60\text{d}, \text{full train}\}$, with $\lambda$ selected strictly on target validation (never target test!).
6. **Full site-specific Ridge model** (`100%` target training data).
7. **Exact algebraic asymmetry decomposition:** Verifies $\mathbb{E}[\hat{y}_{\text{src}}(X_{\text{tgt}})] - \mathbb{E}[y_{\text{src,train}}] = \sum_j w_{\text{src}, j} \cdot (\mu_{\text{tgt}, j} - \mu_{\text{src}, j}) / \sigma_{\text{src}, j}$ alongside physical mounting metrics (`shoulderCfPerGhiKwm2`, `middayCfPerGhiKwm2`, `acToDcRatio`).

---

## 3. Workstream C — Dispatch Reliability & Decision-Focused Diagnostics ([dispatchReliability.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/dispatchReliability.js))

Evaluates whether tariff-weighted training or causal ACI uncertainty policies convert forecast skill into **Holm-Bonferroni-significant** MILP dispatch gains using **unchanged `lpOptimizer.js`** across three contiguous `1,152h` (`48`-day) scenarios:
- `pvdaq_2107_ref_1mwh` (`1 MWh / 250 kW / 500 kW exp`)
- `pvdaq_2107_bess_2mwh` (`2 MWh / 500 kW / 500 kW exp`)
- `pvdaq_9068_ref_5mwh` (`5 MWh / 1.25 MW / 2.5 MW exp`)

Causal candidate policies (zero target-test leakage, `24h` reveal lag for ACI and rolling bias):
- `seasonal_naive_24h` (baseline reference)
- `nwp_ridge_point` (standard unweighted Ridge)
- `tariff_weighted_nwp_ridge` (weighted by deterministic ToU schedule: peak `16–21h = 4.5×`, eve `= 2.0×`, off-peak `= 1.0×`)
- `aci_lower_hedge_025` / `aci_lower_hedge_050` (`pred - k * aci_radius`)
- `aci_uncertainty_gated_blend` (shrinks smoothly toward naive when causal ACI width widens)
- `causal_rolling_bias_corrected` (subtracts trailing `336h` past-revealed daylight bias)

Statistical testing reuses [stage2c_r1_stats_lib.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/scripts/lib/stage2c_r1_stats_lib.js): `$0.01/day` unrounded deadband, paired Wilcoxon signed-rank, exact Sign Test, **Holm-Bonferroni** across all `6` candidate comparisons per scenario, circular `L=7` moving-block bootstrap (`10,000` resamples), and lag-1 autocorrelation (`ac1`).
