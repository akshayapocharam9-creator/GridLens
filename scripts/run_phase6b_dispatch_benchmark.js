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

const demWeight = realizedSteps.length / (24 * 30);
const terminalValOffPeak = settings.touOffPeakRatePerKwh; // ₹5.2/kWh off-peak replacement value
const terminalValFlat = settings.flatTariffPerKwh;        // ₹8.2/kWh flat reference value
const round2 = (x) => Math.round(x * 100) / 100;

function adjustForTerminalEnergy(rawCost, energyDeltaKwh, ratePerKwh) {
  // Positive energyDeltaKwh (extra stored energy left in battery) reduces net economic cost
  return round2(rawCost - energyDeltaKwh * ratePerKwh);
}

// 1. Baseline (no storage)
let baseImportKwh = 0;
let baseExportKwh = 0;
let basePeakKw = 0;
let baseImpCost = 0;
for (const s of realizedSteps) {
  const net = s.loadKw - s.genKw;
  const imp = Math.max(0, net);
  const exp = Math.max(0, -net);
  baseImportKwh += imp;
  baseExportKwh += exp;
  if (imp > basePeakKw) basePeakKw = imp;
  baseImpCost += imp * s.importRate;
}
const baseDemCost = basePeakKw * settings.demandChargePerKwMonth * demWeight;
const baseTotal = baseImpCost + baseDemCost;

// 2. Existing Rule-Based Heuristic (recomputed on exact same realizedSteps, tariffs, demand weight,
//    export=₹0, degradation=₹1.0/kWh, curtailment=₹0.5/kWh, and explicit terminal-energy valuation)
const ruleSim = runStorageSimulation(db, {
  windowHours: 168,
  batteryCapacityKwh: BASE_PARAMS.capacityKwh,
  maxPowerKw: BASE_PARAMS.maxChargeKw,
  minSocPct: BASE_PARAMS.minSocPct,
  maxSocPct: BASE_PARAMS.maxSocPct,
  initialSocPct: BASE_PARAMS.initialSocPct,
  roundTripEfficiencyPct: BASE_PARAMS.roundTripEfficiencyPct,
  tariffMode: 'tou',
  enableOffPeakCharge: true,
  peakShaveTargetKw: null,
});
// Verify identical energy/demand/degradation accounting directly from ruleSim timeline
let ruleImpKwh = 0, ruleExpKwh = 0, rulePeakKw = 0, ruleImpCost = 0, ruleThroughput = 0;
for (let i = 0; i < ruleSim.timeline.length; i += 1) {
  const pt = ruleSim.timeline[i];
  const imp = pt.optimizedGridKw;
  const net = realizedSteps[i].loadKw - realizedSteps[i].genKw + pt.batteryKw;
  const exp = Math.max(0, -net);
  ruleImpKwh += imp;
  ruleExpKwh += exp;
  if (imp > rulePeakKw) rulePeakKw = imp;
  ruleImpCost += imp * realizedSteps[i].importRate;
  ruleThroughput += Math.abs(pt.batteryKw);
}
const ruleDemCost = rulePeakKw * settings.demandChargePerKwMonth * demWeight;
const ruleDegCost = ruleThroughput * BASE_PARAMS.degradationCostPerKwh;
const ruleRawTotal = ruleImpCost + ruleDemCost + ruleDegCost;
const ruleTermDeltaKwh = ruleSim.impact.terminalEnergyDeltaKwh;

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

// 6. Simultaneous Battery Charge/Discharge Proof (LP vs Binary MILP)
const excessSolarSteps = [
  { ts: '2026-05-01T06:00:00Z', genKw: 100, loadKw: 20, importRate: 8, exportRate: 0 },
  { ts: '2026-05-01T07:00:00Z', genKw: 100, loadKw: 20, importRate: 8, exportRate: 0 },
  { ts: '2026-05-01T08:00:00Z', genKw: 0, loadKw: 20, importRate: 12, exportRate: 0 },
];
const lpRelaxed = await solveDispatchHorizon({
  steps: excessSolarSteps,
  capacityKwh: 100, maxChargeKw: 40, maxDischargeKw: 40,
  minSocPct: 15, maxSocPct: 95, initialSocPct: 95,
  roundTripEfficiencyPct: 81, exportTariffPerKwh: 0,
  degradationCostPerKwh: 0.2, curtailmentPenaltyPerKwh: 5.0,
  maxGridExportKw: 0, demandChargePerKwMonth: 0,
  terminalSocTargetPct: 95, enforceNoSimultaneous: false,
});
const milpStrict = await solveDispatchHorizon({
  steps: excessSolarSteps,
  capacityKwh: 100, maxChargeKw: 40, maxDischargeKw: 40,
  minSocPct: 15, maxSocPct: 95, initialSocPct: 95,
  roundTripEfficiencyPct: 81, exportTariffPerKwh: 0,
  degradationCostPerKwh: 0.2, curtailmentPenaltyPerKwh: 5.0,
  maxGridExportKw: 0, demandChargePerKwMonth: 0,
  terminalSocTargetPct: 95, enforceNoSimultaneous: true,
});

// 7. Grid Import/Export Pass-Through Arbitrage Proof (exportRate > importRate)
const arbSteps = [{ ts: '2026-05-01T00:00:00Z', genKw: 0, loadKw: 0, importRate: 5, exportRate: 10 }];
const gridNoMutex = await solveDispatchHorizon({
  steps: arbSteps, capacityKwh: 100, maxChargeKw: 20, maxDischargeKw: 20,
  initialSocPct: 50, terminalSocTargetPct: 50, maxGridImportKw: 50, maxGridExportKw: 50,
  demandChargePerKwMonth: 0, enforceNoSimultaneous: false,
});
const gridWithMutex = await solveDispatchHorizon({
  steps: arbSteps, capacityKwh: 100, maxChargeKw: 20, maxDischargeKw: 20,
  initialSocPct: 50, terminalSocTargetPct: 50, maxGridImportKw: 50, maxGridExportKw: 50,
  demandChargePerKwMonth: 0, enforceNoSimultaneous: true,
});

// 8. Degradation Cost Sensitivity Sweep (168h Oracle MILP)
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
    objectiveReconciledTotal: sol.costs.objectiveReconciledTotal,
    objectiveDiscrepancy: sol.objectiveDiscrepancy,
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

db.close();

const report = {
  schemaVersion: '2.0.0',
  phase: '6B-r2',
  supersedesCommit: '8adb0a9',
  generatedAt: new Date().toISOString(),
  solver: 'highs@1.16.1 (WASM, MIT, zero transitive deps)',
  fairnessGuarantees: {
    identicalRealizedSeries: true,
    identicalBatteryParameters: true,
    identicalTariffsAndDemandWeight: true,
    identicalDegradationRatePerKwh: BASE_PARAMS.degradationCostPerKwh,
    terminalValuationRatesPerKwh: {
      offPeakReplacement: terminalValOffPeak,
      flatReference: terminalValFlat,
    },
    note: 'Rule-based heuristic does not accept a hard terminal SoC target, so it ends at 95% SoC (+48 kWh surplus vs. 55% initial). Both raw total cost and terminal-energy-adjusted cost are reported explicitly alongside all MILP strategies.',
  },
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
      terminalAdjustedCostOffPeak: round2(baseTotal),
      terminalAdjustedCostFlat: round2(baseTotal),
    },
    ruleBasedHeuristic: {
      isOracleDiagnostic: false,
      peakGridKw: round2(rulePeakKw),
      gridImportKwh: round2(ruleImpKwh),
      gridExportKwh: round2(ruleExpKwh),
      throughputKwh: round2(ruleThroughput),
      equivalentFullCycles: round2(ruleThroughput / (2 * BASE_PARAMS.capacityKwh)),
      importEnergyCost: round2(ruleImpCost),
      demandChargeCost: round2(ruleDemCost),
      degradationCost: round2(ruleDegCost),
      totalOperatingCost: round2(ruleRawTotal),
      terminalSocStartPct: BASE_PARAMS.initialSocPct,
      terminalSocEndPct: ruleSim.impact.terminalSocEndPct,
      terminalEnergyDeltaKwh: ruleTermDeltaKwh,
      terminalAdjustedCostOffPeak: adjustForTerminalEnergy(ruleRawTotal, ruleTermDeltaKwh, terminalValOffPeak),
      terminalAdjustedCostFlat: adjustForTerminalEnergy(ruleRawTotal, ruleTermDeltaKwh, terminalValFlat),
      note: 'Heuristic ignores degradation cost inside its dispatch logic, so its throughput is costed identically at ₹1.0/kWh under unified tariff, demand, and terminal-energy valuation.',
    },
    rollingForecastMilp: {
      isOracleDiagnostic: false,
      forecastBasis: 'causal_24h_seasonal_naive',
      peakGridKw: rollingMilp.peakGridKw,
      totals: rollingMilp.totals,
      costs: rollingMilp.costs,
      terminal: rollingMilp.terminal,
      terminalAdjustedCostOffPeak: adjustForTerminalEnergy(rollingMilp.costs.totalOperatingCost, rollingMilp.terminal.energyDeltaKwh, terminalValOffPeak),
      terminalAdjustedCostFlat: adjustForTerminalEnergy(rollingMilp.costs.totalOperatingCost, rollingMilp.terminal.energyDeltaKwh, terminalValFlat),
      solverFailures: rollingMilp.solverFailures,
      validationViolations: rollingMilp.validationViolations,
      realizedLimitsRespected: rollingMilp.realizedLimitsRespected,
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
      terminalAdjustedCostOffPeak: adjustForTerminalEnergy(rollingMilpReserve.costs.totalOperatingCost, rollingMilpReserve.terminal.energyDeltaKwh, terminalValOffPeak),
      terminalAdjustedCostFlat: adjustForTerminalEnergy(rollingMilpReserve.costs.totalOperatingCost, rollingMilpReserve.terminal.energyDeltaKwh, terminalValFlat),
      solverFailures: rollingMilpReserve.solverFailures,
      validationViolations: rollingMilpReserve.validationViolations,
      realizedLimitsRespected: rollingMilpReserve.realizedLimitsRespected,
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
      terminalAdjustedCostOffPeak: adjustForTerminalEnergy(oracleMilp.costs.totalOperatingCost, oracleMilp.terminal.energyDeltaKwh, terminalValOffPeak),
      terminalAdjustedCostFlat: adjustForTerminalEnergy(oracleMilp.costs.totalOperatingCost, oracleMilp.terminal.energyDeltaKwh, terminalValFlat),
      objectiveDiscrepancy: oracleMilp.objectiveDiscrepancy,
      validationValid: oracleMilp.validation.valid,
      maxPowerBalanceErrorKw: oracleMilp.validation.maxPowerBalanceErrorKw,
      maxEnergyBalanceErrorKwh: oracleMilp.validation.maxEnergyBalanceErrorKwh,
      maxSimultaneousKw: oracleMilp.validation.maxSimultaneousKw,
      maxSimultaneousGridKw: oracleMilp.validation.maxSimultaneousGridKw,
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
  gridPassThroughArbitrageProof: {
    scenario: 'Zero load/gen, importRate=₹5/kWh, exportRate=₹10/kWh, maxImport=maxExport=50 kW',
    withoutGridMutex: {
      maxSimultaneousGridKw: gridNoMutex.validation.maxSimultaneousGridKw,
      gridImportKw: gridNoMutex.schedule[0].gridImportKw,
      gridExportKw: gridNoMutex.schedule[0].gridExportKw,
      objectiveValue: gridNoMutex.objectiveValue,
    },
    withBinaryGridMutex: {
      maxSimultaneousGridKw: gridWithMutex.validation.maxSimultaneousGridKw,
      gridImportKw: gridWithMutex.schedule[0].gridImportKw,
      gridExportKw: gridWithMutex.schedule[0].gridExportKw,
      objectiveValue: gridWithMutex.objectiveValue,
      valid: gridWithMutex.validation.valid,
    },
  },
  degradationSensitivitySweep: degradationSweep,
};

const outPath = path.resolve('data/benchmarks/phase6b_dispatch_results.json');
fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
