# GridLens Mathematical & Algorithmic Methodology

Every KPI, forecast score, fault trigger, and storage result in GridLens is traceable to documented equations implemented in `backend/src/services/`.

---

## 1. Renewable Physics Models (`physics.js`)

### Solar PV (NOCT Thermal Derating)
$$T_{\text{cell}} = T_{\text{amb}} + \frac{\text{NOCT} - 20}{800} \cdot G$$
$$f_{\text{temp}} = \text{clamp}\big(1 + \gamma (T_{\text{cell}} - 25),\ 0.65,\ 1.12\big)$$
$$P_{\text{AC}} = \text{clamp}\Big(P_{\text{rated}} \cdot \frac{G}{1000} \cdot f_{\text{temp}} \cdot \eta_{\text{soil}} \cdot \eta_{\text{mismatch}} \cdot \eta_{\text{inv}},\ 0,\ P_{\text{rated}}\Big)$$
Defaults: $\text{NOCT} = 45\,^\circ\text{C}$, $\gamma = -0.004\,^\circ\text{C}^{-1}$, $\eta_{\text{inv}} = 0.96$, $\eta_{\text{mismatch}} = 0.98$.

### Wind Turbine Power Curve
Air density: $\rho = \frac{P}{R_{\text{air}} \cdot (T_{\text{amb}} + 273.15)}$ ($R_{\text{air}} = 287.058\ \text{J/(kg}\cdot\text{K)}$).
- $v < v_{\text{cut-in}}$ (3 m/s) or $v \ge v_{\text{cut-out}}$ (25 m/s): $P = 0$.
- $v_{\text{cut-in}} \le v < v_{\text{rated}}$ (12 m/s): cubic ramp $\frac{v^3 - v_{\text{cut-in}}^3}{v_{\text{rated}}^3 - v_{\text{cut-in}}^3}$.
- $v_{\text{rated}} \le v < v_{\text{cut-out}}$: plateau at $1.0$.
Scaled by $\frac{\rho}{1.225}$, drivetrain efficiency ($0.94$), and yaw loss factor.

### Battery Storage Energy Conservation
$$E_{t+\Delta t} = \begin{cases} E_t(1-\sigma\Delta t) + \eta_c P_{\text{chg}}\Delta t & \text{charging} \\ E_t(1-\sigma\Delta t) - \frac{P_{\text{dis}}}{\eta_d}\Delta t & \text{discharging} \end{cases}$$
With $\eta_c = \eta_d = \sqrt{\eta_{\text{round-trip}}}$, strict bounds $[SoC_{\min}, SoC_{\max}]$, and C-rate power cap.

### Electrical Coupling
$$I = \frac{|P_{\text{kW}}| \cdot 1000}{V \cdot \text{PF}}$$

---

## 2. Fleet KPIs (`analytics.js`)
- **Capacity Factor (%):** $\frac{\overline{P}}{P_{\text{rated}}} \times 100$
- **Performance Ratio (%):** $\frac{\sum E_{\text{actual}}}{\sum E_{\text{expected}}} \times 100$
- **Load Factor (%):** $\frac{\overline{P}_{\text{load}}}{P_{\text{load,peak}}} \times 100$
- **Renewable Share (%):** $\frac{\sum (L_t - G_{\text{import},t})}{\sum L_t} \times 100$
- **CO₂ Avoided (kg):** $\sum (L_t - G_{\text{import},t}) \cdot EF_{\text{grid}}$ (default `0.716 kg CO₂/kWh`, referencing CEA India CO₂ Baseline Database v19; user-configurable in Settings).

---

## 3. AI Forecasting (`forecasting.js`)
- **Split:** Strict chronological partition (default 75% train / 25% held-out test, no random shuffling). Lag features (`t-1`, `t-24`) start at hour 24.
- **Model:** Standardized Multivariate Ridge Regression solved in closed form via Gaussian elimination with partial pivoting:
  $$(Z^T Z + \lambda I)\beta = Z^T(y - \bar{y})$$
  Mean/std scalers are fit **strictly on training rows**. Intercept is unpenalized.
- **Baselines:** Persistence (`t-1`), Seasonal Naive (`t-24`), and 24-hour Moving Average.
- **Metrics:** MAE, RMSE, capacity-normalized $\text{nMAE\%} = \frac{\text{MAE}}{P_{\text{rated}}} \times 100$, safe MAPE% (excluding intervals below 8% of rated capacity to prevent nighttime division distortion), $R^2$, and Forecast Skill Score $1 - \frac{\text{RMSE}}{\text{RMSE}_{\text{seasonal naive}}}$.
- **Uncertainty:** 90% empirical prediction intervals from the 5th and 95th percentiles of training residuals.

---

## 4. Fault Detection (`faults.js`)
Evaluated per incoming/simulated reading with a **6-hour anti-alert-fatigue cooldown** per `(asset_id, fault_type)`:
- `pv_underperformance`: $\text{GHI} \ge 250\ \text{W/m}^2$ and deviation $\le -22\%$ (`-35%` critical).
- `wind_underperformance`: $v \ge 5\ \text{m/s}$ and deviation $\le -25\%$ (`-40%` critical).
- `wind_storm_cutout`: $v \ge 25\ \text{m/s}$.
- `battery_soc_low` / `battery_soc_critical`: SoC $\le 20\%$ / $\le 15\%$.
- `battery_overtemp`: Pack temperature $\ge 42\,^\circ\text{C}$ ($\ge 47\,^\circ\text{C}$ critical).
- `grid_overload`: Feeder load $\ge 85\%$ of rating ($\ge 95\%$ critical).
- `sensor_stuck` / `sensor_out_of_range`: 5+ identical non-zero readings or physical bounds violation.
