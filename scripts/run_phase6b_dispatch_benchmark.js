import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../backend/src/db/database.js';
import { seedDatabase } from '../backend/src/db/seed.js';
import { getSettings } from '../backend/src/services/telemetry.js';
import { getTouRate, runStorageSimulation } from '../backend/src/services/storageOptimizer.js';
import { runRollingHorizonDispatch, solveDispatchHorizon } from '../backend/src/services/lpOptimizer.js';

// Fixed deterministic seeded database (7-day synthetic microgrid benchmark window)
const db = openDatabase(':memory:');
seedDatabase(db, { reset: true, hours: 192, seed: 20260416, endTimeMs: Date.UTC(2026, 4, 10, 12) });
const settings = getSettings(db);

const rows = db.prepare(`
  SELECT
    substr(t.ts, 1, 13) || ':00:00.000Z' AS hour_ts,
    SUM(CASE WHEN a.type IN ('solar','wind') THEN t.power_kw ELSE 0 END) AS gen_kw,
    SUM(CASE WHEN a.type = 'load' THEN t.power_kw ELSE 0 END) AS load_kw
  FROM telemetry t
  INNER JOIN assets a ON a.id = t.asset_id
  GROUP BY hour_ts
  ORDER BY hour_ts ASC
`).all();

const evalRows = rows.slice(-168);
const byMs = new Map(rows.map((r) => [Date.parse(r.hour_ts), { genKw: Number(r.gen_kw), loadKw: Number(r.load_kw) }]));
const realizedSteps = evalRows.map((r) => ({
  ts: r.hour_ts,
  genKw: Number(r.gen_kw),
  loadKw: Number(r.load_kw),
  importRate: getTouRate(r.hour_ts, settings).rate,
  exportRate: 0,
}));

const BASE_PARAMS = {
  capacityKwh: 120,
  maxChargeKw: 40,
  maxDischargeKw: 40,
  minSocPct: 15,
  maxSocPct: 95,
  initialSocPct: 55,
  roundTripEfficiencyPct: 90,
  exportTariffPerKwh: 0,
  degradationCostPerKwh: 1.0,
  curtailmentPenaltyPerKwh: 0.5,
  demandChargePerKwMonth: settings.demandChargePerKwMonth,
  terminalSocTargetPct: 55,
  enforceNoSimultaneous: true,
};

// 1. Baseline (no storage)
let baseImportKwh = 0, baseExportKwh = 0, basePeakKw = 0, baseImpCost = 0;
for (const s of realizedSteps) {
  const net = s.loadKw - s.genKw;
  const imp = Math.max(0, net);
  const exp = Math.max(0, -net);
  baseImportKwh += imp;
  baseExportKwh += exp;
  if (imp > basePeakKw) basePeakKw = imp;
  baseImpCost += imp * s.importRate;
}
const demWeight = realizedSteps.length / (24 * 30);
const baseDemCost = basePeakKw * settings.demandChargePerKwMonth * demWeight;
const baseTotal = baseImpCost + baseDemCost;

// 2. Existing Rule-Based Heuristic evaluated under identical degradation & demand accounting
const ruleSim = runStorageSimulation(db, {
  windowHours: 168,
  batteryCapacityKwh: 120,
  maxPowerKw: 40,
  minSocPct: 15,
  maxSocPct: 95,
  initialSocPct: 55,
  roundTripEfficiencyPct: 90,
  tariffMode: 'tou',
  enableOffPeakCharge: true,
  peakShaveTargetKw: null,
});
const ruleThroughput = ruleSim.optimized.batteryThroughputKwh;
const ruleDegCost = ruleThroughput * BASE_PARAMS.degradationCostPerKwh;
const ruleTotalWithDeg = ruleSim.optimized.totalCost + ruleDegCost;

// 3. Causal 24h Rolling-Horizon MILP (no future leakage)
const makeCausalProvider = (t, h) => {
  const originMs = Date.parse(realizedSteps[t].ts);
  const out = [];
  for (let k = 0; k < h; k += 1) {
    const targetMs = Date.parse(realizedSteps[t + k].ts);
    let refMs = targetMs - 24 * 3_600_000;
    while (refMs > originMs) refMs -= 24 * 3_600_000;
    const ref = byMs.get(refMs) || { genKw: realizedSteps[t].genKw, loadKw: realizedSteps[t].loadKw };
    out.push({ ts: realizedSteps[t + k].ts, genKw: ref.genKw, loadKw: ref.loadKw, importRate: realizedSteps[t + k].importRate, exportRate: 0 });
  }
  return out;
};

const rollingMilp = await runRollingHorizonDispatch({
  realizedSteps,
  forecastProvider: makeCausalProvider,
  horizonHours: 24,
  ...BASE_PARAMS,
  reserveEnergyKwh: 0,
});

// 4. Causal 24h Rolling-Horizon MILP with 12 kWh (10% capacity) uncertainty reserve buffer
const rollingMilpReserve = await runRollingHorizonDispatch({
  realizedSteps,
  forecastProvider: makeCausalProvider,
  horizonHours: 24,
  ...BASE_PARAMS,
  reserveEnergyKwh: 12,
});

// 5. Perfect-Foresight Oracle MILP Upper Bound (NOT operational!)
const oracleMilp = await solveDispatchHorizon({
  steps: realizedSteps,
  ...BASE_PARAMS,
  demandChargeWeight: demWeight,
});

// 6. Simultaneous Charge/Discharge Proof: Continuous LP vs Binary MILP under excess solar + curtailment penalty
const excessSolarSteps = [
  { ts: '2026-05-01T06:00:00Z', genKw: 100, loadKw: 20, importRate: 8, exportRate: 0 },
  { ts: '2026-05-01T07:00:00Z', genKw: 100, loadKw: 20, importRate: 8, exportRate: 0 },
  { ts: '2026-05-01T08:00:00Z', genKw: 0, loadKw: 20, importRate: 12, exportRate: 0 },
];
const lpRelaxed = await solveDispatchHorizon({
  steps: excessSolarSteps,
  capacityKwh: 100,
  maxChargeKw: 40,
  maxDischargeKw: 40,
  minSocPct: 15,
  maxSocPct: 95,
  initialSocPct: 95, // already full -> LP tries to burn excess solar via simultaneous charge+discharge!
  roundTripEfficiencyPct: 81, // eta_c=eta_d=0.90
  exportTariffPerKwh: 0,
  degradationCostPerKwh: 0.2,
  curtailmentPenaltyPerKwh: 5.0,
  maxGridExportKw: 0,
  demandChargePerKwMonth: 0,
  terminalSocTargetPct: 95,
  enforceNoSimultaneous: false,
});
const milpStrict = await solveDispatchHorizon({
  steps: excessSolarSteps,
  capacityKwh: 100,
  maxChargeKw: 40,
  maxDischargeKw: 40,
  minSocPct: 15,
  maxSocPct: 95,
  initialSocPct: 95,
  roundTripEfficiencyPct: 81,
  exportTariffPerKwh: 0,
  degradationCostPerKwh: 0.2,
  curtailmentPenaltyPerKwh: 5.0,
  maxGridExportKw: 0,
  demandChargePerKwMonth: 0,
  terminalSocTargetPct: 95,
  enforceNoSimultaneous: true,
});

// 7. Degradation Cost Sensitivity Sweep (on full 168h Oracle MILP for clean optimality attribution)
const degradationSweep = [];
for (const degCost of [0.0, 0.5, 1.0, 2.0, 4.0, 6.0]) {
  const sol = await solveDispatchHorizon({
    steps: realizedSteps,
    ...BASE_PARAMS,
    degradationCostPerKwh: degCost,
    demandChargeWeight: demWeight,
  });
  degradationSweep.push({
    degradationCostPerKwh: degCost,
    totalOperatingCost: sol.costs.totalOperatingCost,
    importEnergyCost: sol.costs.importEnergyCost,
    degradationCost: sol.costs.degradationCost,
    demandChargeComponent: sol.costs.demandChargeComponent,
    peakGridKw: sol.peakGridKw,
    throughputKwh: sol.totals.batteryThroughputKwh,
    equivalentFullCycles: sol.totals.equivalentFullCycles,
    curtailmentKwh: sol.totals.curtailmentKwh,
    endSocPct: sol.terminal.endSocPct,
    valid: sol.validation.valid,
    solveMs: sol.solveMs,
  });
}

// 8. Curtailment Penalty Sensitivity Sweep
const curtailmentSweep = [];
for (const curtPen of [0.0, 0.5, 2.0, 5.0]) {
  const sol = await solveDispatchHorizon({
    steps: realizedSteps,
    ...BASE_PARAMS,
    curtailmentPenaltyPerKwh: curtPen,
    demandChargeWeight: demWeight,
  });
  curtailmentSweep.push({
    curtailmentPenaltyPerKwh: curtPen,
    totalOperatingCost: sol.costs.totalOperatingCost,
    curtailmentKwh: sol.totals.curtailmentKwh,
    throughputKwh: sol.totals.batteryThroughputKwh,
    maxSimultaneousKw: sol.validation.maxSimultaneousKw,
    valid: sol.validation.valid,
  });
}

db.close();

const round2 = (x) => Math.round(x * 100) / 100;
const report = {
  schemaVersion: '1.0.0',
  phase: '6B',
  generatedAt: new Date().toISOString(),
  solver: 'highs@1.16.1 (WASM, MIT, zero transitive deps)',
  scenario: {
    provenance: 'Deterministic synthetic 7-day microgrid benchmark (seed=20260416, 168h)',
    windowFrom: realizedSteps[0].ts,
    windowTo: realizedSteps[realizedSteps.length - 1].ts,
    currency: settings.currency,
    parameters: BASE_PARAMS,
  },
  comparison: {
    baselineNoStorage: {
      peakGridKw: round2(basePeakKw),
      gridImportKwh: round2(baseImportKwh),
      gridExportKwh: round2(baseExportKwh),
      importEnergyCost: round2(baseImpCost),
      demandChargeCost: round2(baseDemCost),
      totalOperatingCost: round2(baseTotal),
    },
    ruleBasedHeuristic: {
      isOracleDiagnostic: false,
      peakGridKw: ruleSim.optimized.peakGridKw,
      gridImportKwh: ruleSim.optimized.gridImportKwh,
      gridExportKwh: ruleSim.optimized.curtailmentOrExportKwh,
      throughputKwh: ruleThroughput,
      equivalentFullCycles: ruleSim.optimized.equivalentFullCycles,
      degradationCostAdjusted: round2(ruleDegCost),
      totalOperatingCostWithDegradation: round2(ruleTotalWithDeg),
      terminalSocEndPct: ruleSim.impact.terminalSocEndPct,
      terminalEnergyDeltaKwh: ruleSim.impact.terminalEnergyDeltaKwh,
      note: 'Original rule-based heuristic does not model degradation inside dispatch; ₹1.0/kWh applied post-hoc for apples-to-apples comparison.',
    },
    rollingForecastMilp: {
      isOracleDiagnostic: false,
      forecastBasis: 'causal_24h_seasonal_naive',
      peakGridKw: rollingMilp.peakGridKw,
      totals: rollingMilp.totals,
      costs: rollingMilp.costs,
      terminal: rollingMilp.terminal,
      solverFailures: rollingMilp.solverFailures,
      validationViolations: rollingMilp.validationViolations,
      meanSolveMsPerStep: rollingMilp.meanSolveMsPerStep,
      costSavedVsBaseline: round2(baseTotal - rollingMilp.costs.totalOperatingCost),
    },
    rollingForecastMilpWithReserve12kWh: {
      isOracleDiagnostic: false,
      forecastBasis: 'causal_24h_seasonal_naive_plus_12kwh_reserve',
      peakGridKw: rollingMilpReserve.peakGridKw,
      totals: rollingMilpReserve.totals,
      costs: rollingMilpReserve.costs,
      terminal: rollingMilpReserve.terminal,
      solverFailures: rollingMilpReserve.solverFailures,
      validationViolations: rollingMilpReserve.validationViolations,
      meanSolveMsPerStep: rollingMilpReserve.meanSolveMsPerStep,
      costSavedVsBaseline: round2(baseTotal - rollingMilpReserve.costs.totalOperatingCost),
    },
    perfectForesightOracleMilp: {
      isOracleDiagnostic: true,
      warning: 'ORACLE UPPER BOUND ONLY — NOT OPERATIONAL.',
      peakGridKw: oracleMilp.peakGridKw,
      totals: oracleMilp.totals,
      costs: oracleMilp.costs,
      terminal: oracleMilp.terminal,
      validationValid: oracleMilp.validation.valid,
      maxPowerBalanceErrorKw: oracleMilp.validation.maxPowerBalanceErrorKw,
      maxEnergyBalanceErrorKwh: oracleMilp.validation.maxEnergyBalanceErrorKwh,
      maxSimultaneousKw: oracleMilp.validation.maxSimultaneousKw,
      solveMs: oracleMilp.solveMs,
      costSavedVsBaseline: round2(baseTotal - oracleMilp.costs.totalOperatingCost),
    },
  },
  simultaneousChargeDischargeProof: {
    scenario: 'Full battery (95% SoC), excess solar (80 kW surplus), maxExport=0, curtailmentPenalty=₹5/kWh, degradationCost=₹0.2/kWh',
    continuousLpRelaxation: {
      formulation: lpRelaxed.formulation,
      maxSimultaneousKw: lpRelaxed.validation.maxSimultaneousKw,
      valid: lpRelaxed.validation.valid,
      objectiveValue: lpRelaxed.objectiveValue,
      curtailmentKwh: lpRelaxed.totals.curtailmentKwh,
      throughputKwh: lpRelaxed.totals.batteryThroughputKwh,
    },
    binaryMilpStrict: {
      formulation: milpStrict.formulation,
      maxSimultaneousKw: milpStrict.validation.maxSimultaneousKw,
      valid: milpStrict.validation.valid,
      objectiveValue: milpStrict.objectiveValue,
      curtailmentKwh: milpStrict.totals.curtailmentKwh,
      throughputKwh: milpStrict.totals.batteryThroughputKwh,
    },
  },
  degradationSensitivitySweep: degradationSweep,
  curtailmentPenaltySweep: curtailmentSweep,
};

const outPath = path.resolve('data/benchmarks/phase6b_dispatch_results.json');
fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
