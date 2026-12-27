# GridLens Phase 6B Report — Forecast-Aware Battery Optimization (HiGHS MILP)

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Baseline commit:** `ca4ad7d` (`checkpoint-phase6a`)
- **Scope:** Mathematically rigorous 24-hour rolling-horizon battery dispatch optimization (LP/MILP), independent physical constraint validation, economic/degradation sensitivity analysis, and additive `POST /api/storage/optimize` endpoint. Existing `POST /api/storage/simulate`, Phase 5/6A benchmarks, and archived original SIP frontend remain preserved unchanged.

---

## 1. Solver Selection & Verification

| Criterion | `highs@1.16.1` ✅ *Selected* | `javascript-lp-solver@1.2.0` | Custom Pure-JS Simplex |
|---|---|---|---|
| License | `MIT` (verified in `node_modules/highs/package.json`) | `Unlicense` | MIT |
| Runtime dependencies | `0` (`highs.js`, `highs.mjs`, `highs.wasm`) | `0` | `0` |
| Unpacked size | `4.63 MB` (`7` files) | `4.41 MB` (`74` files) | ~`10–15 KB` |
| Windows / Node.js 24 | Pure WASM, zero native compilation, offline | Pure JS + optional SIMD WASM | Native ESM |
| Formulations | LP + **MILP** (binary variables) + convex QP | LP + basic MIP | LP only |
| Diagnostics & stability | Presolve, exact `Optimal`/`Infeasible` status, single-thread reproducible solves | Limited scaling/presolve; ESM scoping caveats | High risk of cycling/ill-conditioning |

`highs@1.16.1` was installed with `--save-exact` (`npm audit`: `0 vulnerabilities`). Solver options are pinned deterministically (`presolve: 'on'`, `threads: 1`, `mip_rel_gap: 1e-6`, `time_limit: 5`, `output_flag: false`).

---

## 2. Mathematical Model (`backend/src/services/lpOptimizer.js`)

For horizon $t \in \{0, \dots, H-1\}$ (default $H = 24\text{ h}$, $\Delta t = 1\text{ h}$):

### Decision Variables
- $p^{\text{chg}}_t, p^{\text{dis}}_t \ge 0$: battery charge/discharge power (kW)
- $E_t \ge 0$: stored energy at end of step $t$ (kWh)
- $g^{\text{imp}}_t, g^{\text{exp}}_t \ge 0$: grid import/export power (kW)
- $p^{\text{curt}}_t \ge 0$: curtailed renewable generation (kW)
- $P^{\text{peak}} \ge P^{\text{peak}}_{\text{prev}}$: billing-period peak grid import (kW)
- $z_t \in \{0, 1\}$ (default `enforceNoSimultaneous: true`): binary mode preventing simultaneous charging & discharging

### Objective
$$\min \sum_{t=0}^{H-1}\Big[c^{\text{imp}}_t g^{\text{imp}}_t - c^{\text{exp}}_t g^{\text{exp}}_t + c^{\text{deg}}(p^{\text{chg}}_t + p^{\text{dis}}_t) + c^{\text{curt}} p^{\text{curt}}_t\Big]\Delta t + c^{\text{dem}}_{\text{eq}}\,P^{\text{peak}}$$

### Hard Constraints
1. **Power balance:** $\hat{P}^{\text{gen}}_t - p^{\text{curt}}_t + g^{\text{imp}}_t - g^{\text{exp}}_t + p^{\text{dis}}_t - p^{\text{chg}}_t = \hat{P}^{\text{load}}_t$
2. **Energy conservation:** $E_t = (1 - \sigma \Delta t)E_{t-1} + \eta_c p^{\text{chg}}_t \Delta t - \frac{p^{\text{dis}}_t}{\eta_d}\Delta t$ (`σ = 0.00015/h`, `η_c = η_d = √RTE`)
3. **SoC bounds (with optional uncertainty reserve):** $E_{\min} + E_{\text{res}} \le E_t \le E_{\max}$
4. **C-rate power limits:** $0 \le p^{\text{chg}}_t \le P^{\text{chg}}_{\max},\; 0 \le p^{\text{dis}}_t \le P^{\text{dis}}_{\max}$
5. **Grid limits & unconditional peak tracking:** $0 \le g^{\text{imp}}_t \le G^{\text{imp}}_{\max},\; 0 \le g^{\text{exp}}_t \le G^{\text{exp}}_{\max},\; P^{\text{peak}} \ge g^{\text{imp}}_t$
6. **Curtailment bounds:** $0 \le p^{\text{curt}}_t \le \max(0, \hat{P}^{\text{gen}}_t)$
7. **Binary mutual exclusion (MILP):** $p^{\text{chg}}_t \le P^{\text{chg}}_{\max} z_t,\; p^{\text{dis}}_t \le P^{\text{dis}}_{\max}(1 - z_t)$
8. **Terminal battery requirement:** Default $E_{H-1} \ge E_{\text{init}}$ (or explicit `terminalSocTargetPct`). Hard mode returns explicit `Infeasible` if unreachable; soft mode reports exact `unmetTargetKwh`.

### Economic Defaults (All Configurable)
- **Export tariff:** `₹0/kWh` (zero net-metering credit)
- **Battery degradation cost:** `₹1.0/kWh` throughput (demonstration assumption; swept across `₹0 → ₹6/kWh`)
- **Curtailment penalty:** `₹0.5/kWh` spilled renewable energy (opportunity/obligation cost)
- **Import tariff & demand charge:** existing GridLens ToU rates (`₹11.5 / ₹8.0 / ₹5.2 / kWh`) and demand charge (`₹320/kW-month`, amortized by `windowHours / 720`)

### Independent Post-Solve Validator (`validateDispatchSchedule`)
Re-verifies every hour independently in plain JS arithmetic (`tolerance = 1e-3`): power balance, energy conservation, SoC bounds, charge/discharge limits, grid import/export limits, curtailment bounds, zero simultaneous charge/discharge, peak tracking, and terminal SoC requirement (distinguishing hard failures from soft rolling-step target tracking).

---

## 3. Simultaneous Charge/Discharge Proof (Continuous LP vs. Binary MILP)

Scenario: Full battery (`95%` SoC), `80 kW` excess solar surplus, `maxGridExport = 0 kW`, `RTE = 81%` (`η_c = η_d = 0.90`), `curtailmentPenalty = ₹5.0/kWh`, **positive** `degradationCost = ₹0.2/kWh`:

| Formulation | `maxSimultaneousKw` | Validator `valid` | Objective (₹) | Curtailment (kWh) | Throughput (kWh) |
|---|---:|---|---:|---:|---:|
| Continuous LP (`enforceNoSimultaneous: false`) | **`32.387 kW`** | **`false`** | `993.02` | `144.774` | `144.790` |
| **Binary MILP (`enforceNoSimultaneous: true`)** | **`0.000 kW`** | **`true`** | `1025.54` | `155.281` | `44.735` |

This proves empirically that a positive degradation penalty alone does **not** prevent simultaneous charging and discharging when curtailment penalties incentivize burning surplus energy through conversion losses. Binary MILP eliminates the artifact completely.

---

## 4. 7-Day Synthetic Microgrid Dispatch Benchmark (`seed=20260416`, `168h`)

All strategies evaluated on identical realized telemetry (`120 kWh / 40 kW`, `90% RTE`, `15%–95% SoC`, `E_init = 55%`, `E_target = 55%`, `deg = ₹1.0/kWh`, `export = ₹0/kWh`, `demand = ₹320/kW-month`):

| Strategy | Oracle? | Peak (kW) | Import Cost (₹) | Deg. Cost (₹) | Demand Cost (₹) | Total Cost (₹) | End SoC | Throughput (EFC) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Baseline (no storage) | No | `46.95` | `20,220.24` | `0.00` | `3,505.23` | `23,725.47` | — | `0.00` |
| Rule-based heuristic *(post-hoc ₹1/kWh deg)* | No | `46.70` | — | `1,242.30` | — | `20,819.30` | `95.0%` (`+48 kWh`) | `5.18` |
| Rolling MILP (`24h causal naive`, `res=0`) | No | `49.15` | `16,856.49` | `1,739.32` | `3,669.94` | `22,265.75` | `55.0%` (`0 kWh`) | `7.25` |
| Rolling MILP (`24h causal naive`, `res=12 kWh`) | No | `49.68` | `17,295.20` | `1,587.35` | `3,709.29` | `22,591.84` | `55.0%` (`0 kWh`) | `6.61` |
| **Perfect-Foresight Oracle MILP** | **YES** | **`26.49`** | `15,120.71` | `1,400.95` | `1,977.99` | **`18,499.65`** | `55.0%` (`0 kWh`) | `5.84` |

*(Rolling MILP achieved `solverFailures: 0`, `validationViolations: 0`, mean solve time **`15.0–17.4 ms/step`**; Oracle MILP solved the full 168h MILP in `229.85 ms` with `maxPowerBalanceErrorKw: 0`, `maxEnergyBalanceErrorKwh: 0`, `maxSimultaneousKw: 0`.)*

**Honest takeaway:** With imperfect `24h` seasonal-naive forecasts, rolling MILP saved `₹1,459.72` vs. no-storage baseline but incurred higher peak demand (`49.15 kW`) and cost (`₹22,266`) than the rule-based heuristic (`₹20,819`, ending at `95%` SoC) — demonstrating how forecast errors directly erode demand-charge performance compared to the `₹18,500` (`26.49 kW` peak) perfect-foresight oracle upper bound.

---

## 5. Degradation Cost Sensitivity Sweep (168h Oracle MILP)

| `c_deg` (₹/kWh) | Total Cost (₹) | Import Cost (₹) | Deg. Cost (₹) | Demand Cost (₹) | Peak (kW) | Throughput (kWh) | EFC | Valid |
|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `0.0` | `16,944.05` | `14,531.08` | `0.00` | `2,412.98` | `32.32` | `1,669.41` | `6.96` | `true` |
| `0.5` | `17,747.91` | `14,782.23` | `787.00` | `2,178.68` | `29.18` | `1,574.00` | `6.56` | `true` |
| `1.0` | `18,499.65` | `15,120.71` | `1,400.95` | `1,977.99` | `26.49` | `1,400.95` | `5.84` | `true` |
| `2.0` | `19,584.81` | `15,582.20` | `2,011.92` | `1,990.69` | `26.66` | `1,005.96` | `4.19` | `true` |
| `4.0` | `21,292.87` | `16,236.76` | `3,052.45` | `2,003.66` | `26.83` | `763.11` | `3.18` | `true` |
| `6.0` | `22,552.52` | `18,523.28` | `1,906.14` | `2,123.10` | `28.43` | `317.69` | `1.32` | `true` |

Throughput decreases monotonically as degradation cost rises (`1,669 → 318 kWh`), confirming economically consistent dispatch behavior.

---

## 6. Verification & Bug Caught During Testing
- **Bug caught by independent validator:** Initially, `pk - gi_t >= 0` was omitted when `demandChargePerKwMonth === 0`, causing `peakGridKw` to report `0` on zero-demand-charge problems. Fixed by enforcing `pk - gi_t >= 0` unconditionally.
- **Automated tests:** **`38 / 38` passed** (`1.72 s`), including 7 new tests in [lp_optimizer.test.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/tests/lp_optimizer.test.js) covering closed-form arbitrage, self-discharge retention, continuous LP vs. binary MILP simultaneous charge/discharge, hard infeasibility & soft terminal target reporting, validator tamper detection, degradation monotonicity, and `POST /api/storage/optimize` integration.
- **Real headless Chrome `159.0.8154.113` regression:** Passed with `consoleErrors: []`, `exceptions: []`, `failedRequests: []`, `cspViolations: []`, `forecastTotalRows: 10`, `parityMismatches: []`, `storageOk: true`.

---

## 7. Files Added / Modified
- **Added:** `backend/src/services/lpOptimizer.js`, `scripts/run_phase6b_dispatch_benchmark.js`, `data/benchmarks/phase6b_dispatch_results.json`, `tests/lp_optimizer.test.js`, `docs/PHASE6B_OPTIMIZER_REPORT.md`
- **Modified:** `package.json` & `package-lock.json` (`highs@1.16.1`, MIT, 0 transitive deps), `backend/src/routes/api.js` (additive `POST /api/storage/optimize`)

## 8. Limitations
- Uses hourly resolution (15-min utility demand meters can record sharper intra-hour spikes).
- Linearized throughput degradation cost does not capture SoC-dependent calendar aging, C-rate stress, or temperature-accelerated fade.
- Demonstration scenario uses synthetic microgrid telemetry; live/historical real-site savings depend on actual tariffs, meter peak rules, and forecast accuracy.
- The `Storage & Dispatch` frontend view (`storage.js`) still defaults to the rule-based `POST /api/storage/simulate` endpoint; integrating an optional MILP toggle in the UI can follow cleanly when approved.
