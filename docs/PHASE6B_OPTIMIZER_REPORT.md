# GridLens Phase 6B Report — Forecast-Aware Battery Optimization (HiGHS MILP)

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Revision:** **Phase 6B-r2** (audit corrections built directly on top of preserved commit `8adb0a9` / `checkpoint-phase6b` and baseline `ca4ad7d` / `checkpoint-phase6a`).
- **Scope:** Mathematically rigorous 24-hour rolling-horizon battery dispatch optimization (HiGHS WASM LP/MILP), independent physical constraint validation, objective/cost reconciliation, binary battery **and** grid mutual exclusion, fair benchmark comparison with explicit terminal-energy valuation, and Storage & Dispatch UI integration. Existing `/api/storage/simulate`, Phase 5/6A benchmarks, and original SIP archive remain untouched.

---

## 1. Audit Corrections Implemented in Phase 6B-r2

1. **Reserve-aware independent validation (`validateDispatchSchedule`)**: Explicitly passes `effectiveMinEnergyKwh = minE + reserveEnergyKwh` from `solveDispatchHorizon` into the validator and flags `'reserve_floor'` when `minE <= E < effMinE`.
2. **Exact objective & cost reconciliation**: Reports `incrementalDemandCharge`, `baselineDemandChargeConstant` (`existingBillingPeakKw * demCoeff`), `totalBillingDemandCharge`, `terminalSlackPenaltyCost`, `totalOperatingCost`, `objectiveReconciledTotal`, and `objectiveDiscrepancy` (`< 0.01` verified for nonzero `existingBillingPeakKw` and soft terminal slack!).
3. **Binary grid import/export mutual exclusion (`u_t ∈ {0, 1}`)**: Enforces `gi_t <= gImpMax * u_t` and `ge_t <= gExpMax * (1 - u_t)` whenever `enforceNoSimultaneous` is true, preventing artificial grid pass-through arbitrage when `exportRate > importRate` (`simultaneous_grid_import_export` independently checked by validator).
4. **Input & realized-dispatch validation**: Rejects out-of-range `initialSocPct`, `terminalSocTargetPct`, `minSocPct >= maxSocPct`, and excessive `reserveEnergyKwh` with clear HTTP `400` `AppError` codes (`INVALID_INITIAL_SOC`, etc.). In `runRollingHorizonDispatch`, realized forecast deviations that breach `maxGridImportKw` trigger bounded emergency battery discharge within BMS limits; any remaining excess is explicitly recorded in `realizedGridViolations` (`realizedLimitsRespected: false`).
5. **Fair benchmark comparison (`schemaVersion: 2.0.0`)**: Unifies realized series, battery limits, ToU tariffs, demand weight (`168/720`), degradation (`₹1.0/kWh`), and explicit terminal-energy valuation across all strategies (reporting both raw and terminal-energy-adjusted costs at off-peak `₹5.2/kWh` and flat `₹8.2/kWh` rates).
6. **Storage & Dispatch UI integration (`frontend/src/views/storage.js`)**: Adds accessible 3-mode tabs preserving `Rule-Based Simulation` as default alongside `Forecast-Aware Rolling MILP` (explicitly labeled causal 24h seasonal-naive — NOT NWP) and `Perfect-Foresight Oracle` (explicitly flagged `Oracle Diagnostic — NOT Operational`), rendering cost breakdown, objective reconciliation, independent validation banner, SVG charts, and 24-hour dispatch schedule table.

---

## 2. Solver Selection & Verification

`highs@1.16.1` (`--save-exact`, **MIT** license verified in `node_modules/highs/package.json`, `0` transitive deps, `4.63 MB` unpacked, pure WASM offline Windows/Node.js 24, `npm audit`: `0 vulnerabilities`). Reproducible solver options: `presolve: 'on'`, `threads: 1`, `mip_rel_gap: 1e-6`, `time_limit: 5`, `output_flag: false`.

---

## 3. Mathematical Mutual-Exclusion Proofs

### 3.1 Battery Simultaneous Charge/Discharge (LP vs. Binary MILP)
Full battery (`95%` SoC), `80 kW` solar surplus, `maxExport = 0`, `RTE = 81%`, `curtailmentPenalty = ₹5/kWh`, positive `degradationCost = ₹0.2/kWh`:

| Formulation | `maxSimultaneousKw` | Validator `valid` | Objective (₹) | Curtailment (kWh) | Throughput (kWh) |
|---|---:|---|---:|---:|---:|
| Continuous LP (`enforceNoSimultaneous: false`) | `32.387 kW` | `false` | `993.02` | `144.774` | `144.790` |
| **Binary MILP (`enforceNoSimultaneous: true`)** | **`0.000 kW`** | **`true`** | `1,025.54` | `155.281` | `44.735` |

### 3.2 Grid Pass-Through Arbitrage (`exportRate = ₹10 > importRate = ₹5`, zero load/gen)

| Formulation | `maxSimultaneousGridKw` | Grid Imp (kW) | Grid Exp (kW) | Objective (₹) | Valid |
|---|---:|---:|---:|---:|---|
| Without grid mutex (`enforceNoSimultaneous: false`) | `49.992 kW` | `50.000` | `49.992` | `-249.913` | `false` *(if checked)* |
| **With binary grid mutex (`enforceNoSimultaneous: true`)** | **`0.000 kW`** | `0.008` | `0.000` | `0.047` | **`true`** |

*(The `0.008 kW` import strictly offsets hourly self-discharge `50 × 0.00015 / 0.9487` to hold the 50% terminal SoC target.)*

---

## 4. Before vs. After Fair Benchmark Comparison (`seed=20260416`, `168h`)

All strategies evaluated on identical realized telemetry (`120 kWh / 40 kW`, `90% RTE`, `15–95% SoC`, `E_init = 55%`, `deg = ₹1.0/kWh`, `export = ₹0/kWh`, `demand = ₹320/kW-month`, `weight = 168/720`). Note: the rule-based heuristic does not enforce a terminal SoC target and finishes at `95%` SoC (`+48 kWh`). Historical `8adb0a9` results remain preserved in Git history.

> **Demand-charge disclosure:** The `windowHours / 720` factor (`168 / 720 = 0.2333`, effective `₹74.67/kW`) is a **prorated experimental approximation for shorter benchmark windows — NOT an actual monthly electricity bill**. Monthly utility demand charges are non-additive step functions (`₹320/kW` set by the single highest peak in the billing cycle). A **full 720-hour (30-day) billing-cycle simulation** is preferred when evaluating monthly demand-charge impact.

> **Terminal-energy disclosure:** The `₹5.2/kWh` (off-peak) and `₹8.2/kWh` (flat) terminal-energy valuation rates are **sensitivity assumptions for analytical comparison only — NOT realized cash savings**. Actual economic value of leftover stored energy depends on replacement energy price, round-trip efficiency, and future operating conditions.

| Strategy | Peak (kW) | `8adb0a9` Raw Cost (₹) | `6B-r2` Raw Cost (₹) | End SoC (Δ kWh) | Sensitivity @ ₹5.2 (₹)* | Sensitivity @ ₹8.2 (₹)* |
|---|---:|---:|---:|---|---:|---:|
| Baseline (no storage) | `46.95` | `23,725.47` | `23,725.47` | — | `23,725.47` | `23,725.47` |
| Rule-based heuristic | `46.70` | `20,819.30` | `20,818.91` | `95.0%` (`+48.0`) | **`20,569.31`** | **`20,425.31`** |
| Rolling MILP (`causal 24h naive`, `res=0`) | `49.15` | `22,265.75` | `22,265.56` | `55.0%` (`0.0`) | `22,265.56` | `22,265.56` |
| Rolling MILP (`causal 24h naive`, `res=12 kWh`) | `49.68` | `22,591.84` | `22,591.84` | `55.0%` (`0.0`) | `22,591.84` | `22,591.84` |
| Perfect-Foresight Oracle MILP *(NOT operational)* | **`26.49`** | `18,499.65` | `18,499.65` | `55.0%` (`0.0`) | **`18,499.65`** | **`18,499.65`** |

*\*Analytical sensitivity comparisons only — not realized cash savings. Rule-based throughput, peak demand, and terminal delta are computed from unrounded internal `stepBatteryState` values (matching `runStorageSimulation` behavior).*

*(Tiny `₹0.10–0.19` difference in rule-based and rolling MILP raw costs reflects direct timeline-level recalculation and exact binary grid mutex enforcement. Oracle MILP verified `objectiveDiscrepancy: 0`, `maxPowerBalanceErrorKw: 0`, `maxEnergyBalanceErrorKwh: 0`, `maxSimultaneousKw: 0`, `maxSimultaneousGridKw: 0`, `validationValid: true`.)*

---

## 5. Verification Executed

- **Full Node test suite:** **`42 / 42` passed** (`1.94 s`), including 4 new audit regression tests in [lp_optimizer.test.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/tests/lp_optimizer.test.js) covering reserve-floor rejection, nonzero `existingBillingPeakKw` + soft terminal slack reconciliation, binary grid mutex pass-through prevention, invalid `initialSocPct` rejection, and realized grid limit emergency-discharge + violation flagging.
- **Integrity checks:**
  - `data/benchmarks/benchmark_results.json` (Phase 5): **UNCHANGED** vs. `8adb0a9`.
  - `data/benchmarks/nwp_benchmark_results.json` (Phase 6A): **UNCHANGED** vs. `8adb0a9`.
  - Original SIP archive SHA-256 hashes: exact match (`app.js`: `da9dbf7d6d86cc49…`, `index.html`: `58cd1abe066fc372…`, `style.css`: `c351315e78249af1…`).
  - `npm ls --depth=0`: clean (`highs@1.16.1`).
  - `data/raw/`: ignored via `.gitignore:10`.
- **Real headless Chrome `159.0.8154.113` verification:**
  - Existing 7-journey regression (`verify_browser.mjs`): `consoleErrors: []`, `exceptions: []`, `failedRequests: []`, `cspViolations: []`, `forecastTotalRows: 10`, `parityMismatches: []`, `storageOk: true`, desktop/tablet/mobile overflow `false`.
  - Storage MILP 3-tab UI check: `Rule-Based Simulation`, `Forecast-Aware Rolling MILP` (`tables: [8, 24]`, `svgs: 2`, causal 24h seasonal-naive badge, `NOT live NWP` disclaimer, `VALID`), and `Perfect-Foresight Oracle` (`tables: [9, 24]`, `svgs: 2`, `Oracle Diagnostic — NOT Operational` badge, `Solver Objective (reconciled)` row, `VALID`); `errors: []`, `csp: []`, zero overflow at 1440px, 768px, and 390px.

---

## 6. Files Changed in Phase 6B-r2
- `backend/src/services/lpOptimizer.js`
- `scripts/run_phase6b_dispatch_benchmark.js`
- `data/benchmarks/phase6b_dispatch_results.json`
- `frontend/src/api.js`
- `frontend/src/views/storage.js`
- `tests/lp_optimizer.test.js`
- `docs/PHASE6B_OPTIMIZER_REPORT.md`

## 7. Remaining Limitations
- Operational rolling MILP currently uses a **causal 24h seasonal-naive forecast** (Phase 6A archived NWP / trained Ridge integration is not yet wired into `POST /api/storage/optimize`).
- Hourly resolution averages intra-hour spikes; 15-min utility meters may record higher momentary peaks.
- Linear throughput degradation does not model SoC-dependent calendar aging or thermal stress.
- Simulation-only decision support: GridLens does not control physical inverters or BMS hardware.
