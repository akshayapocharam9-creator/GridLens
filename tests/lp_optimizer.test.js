import test from 'node:test';
import assert from 'node:assert/strict';
import { createGridLensApp } from '../backend/src/server.js';
import {
  runRollingHorizonDispatch,
  solveDispatchHorizon,
  validateDispatchSchedule,
} from '../backend/src/services/lpOptimizer.js';

const approxEqual = (actual, expected, tol = 1e-3, msg = '') => {
  assert.ok(Math.abs(actual - expected) <= tol, `${msg} expected ${expected}, got ${actual} (diff ${Math.abs(actual - expected)})`);
};

test('analytical LP proof 1: two-step ToU arbitrage with 90% RTE matches closed-form optimum exactly', async () => {
  // t=0: buy cheap energy at ₹4/kWh to store 20 kWh (need 20/sqrt(0.9) kWh input)
  // t=1: discharge to cover load = 20*sqrt(0.9) kWh avoiding ₹12/kWh peak tariff
  const eta = Math.sqrt(0.9);
  const peakLoad = 20 * eta;
  const sol = await solveDispatchHorizon({
    steps: [
      { ts: '2026-05-01T00:00:00Z', genKw: 0, loadKw: 0, importRate: 4, exportRate: 0 },
      { ts: '2026-05-01T01:00:00Z', genKw: 0, loadKw: peakLoad, importRate: 12, exportRate: 0 },
    ],
    capacityKwh: 100,
    maxChargeKw: 50,
    maxDischargeKw: 50,
    minSocPct: 20,
    maxSocPct: 80,
    initialSocPct: 20,
    roundTripEfficiencyPct: 90,
    selfDischargePerHour: 0,
    degradationCostPerKwh: 0,
    curtailmentPenaltyPerKwh: 0,
    demandChargePerKwMonth: 0,
    terminalSocTargetPct: 20,
    enforceNoSimultaneous: true,
  });

  assert.equal(sol.status, 'Optimal');
  assert.equal(sol.feasible, true);
  assert.equal(sol.validation.valid, true);
  const expectedCharge = 20 / eta;
  const expectedCost = 4 * expectedCharge; // 100% of peak load covered by battery
  approxEqual(sol.schedule[0].chargeKw, expectedCharge, 1e-3, 't=0 charge');
  approxEqual(sol.schedule[1].dischargeKw, peakLoad, 1e-3, 't=1 discharge');
  approxEqual(sol.schedule[1].gridImportKw, 0, 1e-3, 't=1 import');
  approxEqual(sol.objectiveValue, expectedCost, 1e-2, 'objective');
});

test('analytical LP proof 2: self-discharge loss obeys exact retention equation', async () => {
  const sol = await solveDispatchHorizon({
    steps: [
      { ts: '2026-05-01T00:00:00Z', genKw: 0, loadKw: 0, importRate: 10, exportRate: 0 },
      { ts: '2026-05-01T01:00:00Z', genKw: 0, loadKw: 0, importRate: 10, exportRate: 0 },
    ],
    capacityKwh: 100,
    maxChargeKw: 20,
    maxDischargeKw: 20,
    minSocPct: 10,
    maxSocPct: 95,
    initialSocPct: 50,
    selfDischargePerHour: 0.01,
    degradationCostPerKwh: 0,
    curtailmentPenaltyPerKwh: 0,
    demandChargePerKwMonth: 0,
    terminalSocTargetPct: 45,
    enforceNoSimultaneous: true,
  });

  assert.equal(sol.validation.valid, true);
  // Idle battery: 50 -> 49.5 -> 49.005 kWh (strictly above 45 kWh target, zero import!)
  approxEqual(sol.schedule[0].energyStoredKwh, 49.5, 1e-3, 't=0 self-discharge');
  approxEqual(sol.schedule[1].energyStoredKwh, 49.005, 1e-3, 't=1 self-discharge');
  approxEqual(sol.objectiveValue, 0, 1e-4, 'zero cost when idle');
});

test('binary MILP prevents simultaneous charge/discharge that continuous LP exploits under curtailment penalty', async () => {
  const steps = [
    { ts: '2026-05-01T06:00:00Z', genKw: 100, loadKw: 20, importRate: 8, exportRate: 0 },
    { ts: '2026-05-01T07:00:00Z', genKw: 100, loadKw: 20, importRate: 8, exportRate: 0 },
    { ts: '2026-05-01T08:00:00Z', genKw: 0, loadKw: 20, importRate: 12, exportRate: 0 },
  ];
  const opts = {
    steps,
    capacityKwh: 100,
    maxChargeKw: 40,
    maxDischargeKw: 40,
    minSocPct: 15,
    maxSocPct: 95,
    initialSocPct: 95, // already full with zero export allowed
    roundTripEfficiencyPct: 81, // eta_c = eta_d = 0.9
    exportTariffPerKwh: 0,
    degradationCostPerKwh: 0.2, // positive degradation penalty alone is NOT enough!
    curtailmentPenaltyPerKwh: 5.0,
    maxGridExportKw: 0,
    demandChargePerKwMonth: 0,
    terminalSocTargetPct: 95,
  };

  const lpRelaxed = await solveDispatchHorizon({ ...opts, enforceNoSimultaneous: false });
  assert.ok(
    lpRelaxed.validation.maxSimultaneousKw > 1.0,
    `Expected continuous LP to exploit simultaneous charge/discharge, got ${lpRelaxed.validation.maxSimultaneousKw}`
  );
  assert.equal(lpRelaxed.validation.valid, false);

  const milpStrict = await solveDispatchHorizon({ ...opts, enforceNoSimultaneous: true });
  assert.equal(milpStrict.status, 'Optimal');
  assert.equal(milpStrict.validation.maxSimultaneousKw, 0);
  assert.equal(milpStrict.validation.valid, true);
});

test('infeasibility detection and soft terminal target reporting work honestly', async () => {
  const steps = [{ ts: '2026-05-01T00:00:00Z', genKw: 0, loadKw: 10, importRate: 8, exportRate: 0 }];
  // Hard mode: start 20%, max charge 10 kW for 1h on 100 kWh cannot reach 80%!
  const hardInf = await solveDispatchHorizon({
    steps,
    capacityKwh: 100,
    maxChargeKw: 10,
    maxDischargeKw: 10,
    minSocPct: 15,
    maxSocPct: 95,
    initialSocPct: 20,
    terminalSocTargetPct: 80,
    terminalConstraintMode: 'hard',
  });
  assert.equal(hardInf.feasible, false);
  assert.equal(hardInf.status, 'Infeasible');

  // Soft mode: solves cleanly and reports exact unmet terminal energy
  const softSol = await solveDispatchHorizon({
    steps,
    capacityKwh: 100,
    maxChargeKw: 10,
    maxDischargeKw: 10,
    minSocPct: 15,
    maxSocPct: 95,
    initialSocPct: 20,
    terminalSocTargetPct: 80,
    terminalConstraintMode: 'soft',
    terminalPenaltyPerKwh: 500,
  });
  assert.equal(softSol.feasible, true);
  assert.equal(softSol.terminal.targetMet, false);
  assert.ok(softSol.terminal.unmetTargetKwh > 50, `Expected >50 kWh unmet, got ${softSol.terminal.unmetTargetKwh}`);
});

test('independent validator catches corrupted power balance, energy conservation, and simultaneous dispatch', () => {
  const params = {
    steps: [{ ts: '2026-05-01T00:00:00Z', genKw: 0, loadKw: 10 }],
    capacityKwh: 100,
    initialSocPct: 50,
    minSocPct: 15,
    maxSocPct: 95,
    maxChargeKw: 20,
    maxDischargeKw: 20,
    maxGridImportKw: 100,
    maxGridExportKw: 100,
    chargeEfficiency: 0.95,
    dischargeEfficiency: 0.95,
    selfDischargePerHour: 0,
    dtHours: 1,
    terminalTargetEnergyKwh: 50,
  };
  const bad = [{
    chargeKw: 5,
    dischargeKw: 5, // simultaneous!
    gridImportKw: 12, // violates power balance (0+12+5-5=12 != 10)!
    gridExportKw: 0,
    curtailmentKw: 0,
    energyStoredKwh: 42, // violates energy balance & terminal SoC!
  }];
  const v = validateDispatchSchedule(bad, params);
  assert.equal(v.valid, false);
  const names = new Set(v.violations.map((x) => x.constraint));
  assert.ok(names.has('power_balance'));
  assert.ok(names.has('energy_balance'));
  assert.ok(names.has('simultaneous_charge_discharge'));
  assert.ok(names.has('terminal_soc'));
});

test('degradation cost sweep monotonically reduces (never increases) battery cycling throughput', async () => {
  const steps = Array.from({ length: 24 }, (_, h) => ({
    ts: new Date(Date.UTC(2026, 4, 1, h)).toISOString(),
    genKw: h >= 7 && h <= 17 ? 40 * Math.sin(((h - 6) * Math.PI) / 12) : 2,
    loadKw: h >= 18 && h <= 22 ? 35 : 18,
    importRate: h >= 18 && h <= 22 ? 11.5 : (h < 6 ? 5.2 : 8.0),
    exportRate: 0,
  }));
  const throughputs = [];
  for (const deg of [0, 1.0, 3.0, 8.0]) {
    const sol = await solveDispatchHorizon({
      steps,
      capacityKwh: 100,
      maxChargeKw: 30,
      maxDischargeKw: 30,
      degradationCostPerKwh: deg,
      curtailmentPenaltyPerKwh: 0.5,
      demandChargePerKwMonth: 320,
      terminalSocTargetPct: 50,
      initialSocPct: 50,
    });
    assert.equal(sol.validation.valid, true);
    throughputs.push(sol.totals.batteryThroughputKwh);
  }
  for (let i = 1; i < throughputs.length; i += 1) {
    assert.ok(
      throughputs[i] <= throughputs[i - 1] + 0.05,
      `Throughput should not rise with higher degradation cost: ${throughputs}`
    );
  }
});

test('POST /api/storage/optimize integrates cleanly with DB, enforces constraints, and tags oracle diagnostic', async () => {
  const app = createGridLensApp({
    env: { DB_PATH: ':memory:', PORT: '0', LOG_LEVEL: 'silent', WEATHER_API_ENABLED: 'false', OPENAI_API_KEY: '' },
    seedHours: 168,
  });
  const { url } = await app.listen(0, '127.0.0.1');
  try {
    const res = await fetch(`${url}/api/storage/optimize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        windowHours: 48,
        horizonHours: 24,
        batteryCapacityKwh: 120,
        maxPowerKw: 40,
        exportTariffPerKwh: 0,
        degradationCostPerKwh: 1.0,
        curtailmentPenaltyPerKwh: 0.5,
        reserveEnergyKwh: 6,
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.solver, 'highs@1.16.1 (WASM, MIT)');
    assert.equal(data.rollingForecastMilp.isOracleDiagnostic, false);
    assert.equal(data.rollingForecastMilp.solverFailures, 0);
    assert.equal(data.rollingForecastMilp.validationViolations, 0);
    assert.equal(data.rollingForecastMilp.realizedLimitsRespected, true);
    assert.equal(data.perfectForesightOracle.isOracleDiagnostic, true);
    assert.equal(data.perfectForesightOracle.validation.valid, true);
    assert.ok(data.perfectForesightOracle.objectiveDiscrepancy < 0.05);
    assert.ok(
      data.perfectForesightOracle.costs.totalOperatingCost <= data.rollingForecastMilp.costs.totalOperatingCost + 1.0,
      'Oracle upper bound must be at least as good as causal rolling forecast'
    );

    // Out-of-bounds initial SoC via HTTP returns clean 400 validation error
    const badSoc = await fetch(`${url}/api/storage/optimize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ minSocPct: 20, maxSocPct: 80, initialSocPct: 10 }),
    });
    assert.equal(badSoc.status, 400);
  } finally {
    await app.close();
  }
});

test('audit fix 1: reserve-aware validator rejects schedules below effective reserve floor even above minSocPct', async () => {
  const steps = [
    { ts: '2026-05-01T00:00:00Z', genKw: 0, loadKw: 20, importRate: 15, exportRate: 0 },
    { ts: '2026-05-01T01:00:00Z', genKw: 0, loadKw: 0, importRate: 4, exportRate: 0 },
  ];
  const sol = await solveDispatchHorizon({
    steps,
    capacityKwh: 100,
    maxChargeKw: 50,
    maxDischargeKw: 50,
    minSocPct: 15,
    maxSocPct: 95,
    initialSocPct: 50,
    terminalSocTargetPct: 50,
    reserveEnergyKwh: 20, // effMinE = 35 kWh (> base min 15 kWh)
    demandChargePerKwMonth: 0,
  });
  assert.equal(sol.validation.valid, true);
  assert.equal(sol.validation.effectiveMinEnergyKwh, 35);
  assert.ok(sol.schedule[0].energyStoredKwh >= 35 - 1e-3);

  // Tamper schedule to 25 kWh (> minE 15, < effMinE 35): validator MUST catch 'reserve_floor'
  const eta = Math.sqrt(0.9);
  const dis = (50 * (1 - 0.00015) - 25) * eta;
  const tampered = [
    {
      chargeKw: 0,
      dischargeKw: dis,
      gridImportKw: 20 - dis,
      gridExportKw: 0,
      curtailmentKw: 0,
      energyStoredKwh: 25,
    },
  ];
  const v = validateDispatchSchedule(tampered, {
    steps: [steps[0]],
    capacityKwh: 100,
    initialSocPct: 50,
    minSocPct: 15,
    maxSocPct: 95,
    effectiveMinEnergyKwh: 35,
    maxChargeKw: 50,
    maxDischargeKw: 50,
    maxGridImportKw: 1000,
    maxGridExportKw: 1000,
    chargeEfficiency: eta,
    dischargeEfficiency: eta,
    selfDischargePerHour: 0.00015,
    dtHours: 1,
    terminalTargetEnergyKwh: 20,
    enforceHardTerminal: false,
  });
  assert.equal(v.valid, false);
  assert.ok(v.violations.some((x) => x.constraint === 'reserve_floor'), `Expected reserve_floor violation, got ${JSON.stringify(v.violations)}`);
});

test('audit fix 2: objective reconciles exactly with nonzero existingBillingPeakKw and soft terminal slack', async () => {
  // Case A: nonzero existingBillingPeakKw (30 kW > load 20 kW)
  const pkSol = await solveDispatchHorizon({
    steps: [{ ts: '2026-05-01T00:00:00Z', genKw: 0, loadKw: 20, importRate: 8, exportRate: 0 }],
    capacityKwh: 100,
    maxChargeKw: 20,
    maxDischargeKw: 20,
    initialSocPct: 50,
    terminalSocTargetPct: 50,
    demandChargePerKwMonth: 320,
    demandChargeWeight: 1,
    existingBillingPeakKw: 30,
  });
  assert.equal(pkSol.validation.valid, true);
  assert.equal(pkSol.costs.incrementalDemandCharge, 0);
  assert.equal(pkSol.costs.baselineDemandChargeConstant, 9600);
  assert.equal(pkSol.costs.totalBillingDemandCharge, 9600);
  assert.ok(pkSol.objectiveDiscrepancy < 0.01, `Expected reconciled objective, diff=${pkSol.objectiveDiscrepancy}`);
  approxEqual(pkSol.objectiveValue, pkSol.costs.objectiveReconciledTotal, 0.02, 'existingBillingPeakKw reconciled');

  // Case B: soft terminal slack penalty explicitly reported and reconciled
  const softSol = await solveDispatchHorizon({
    steps: [{ ts: '2026-05-01T00:00:00Z', genKw: 0, loadKw: 10, importRate: 8, exportRate: 0 }],
    capacityKwh: 100,
    maxChargeKw: 10,
    maxDischargeKw: 10,
    minSocPct: 15,
    maxSocPct: 95,
    initialSocPct: 20,
    terminalSocTargetPct: 80,
    terminalConstraintMode: 'soft',
    terminalPenaltyPerKwh: 500,
    demandChargePerKwMonth: 0,
  });
  assert.ok(softSol.costs.terminalSlackPenaltyCost > 25000);
  assert.ok(softSol.objectiveDiscrepancy < 0.05, `Expected reconciled soft objective, diff=${softSol.objectiveDiscrepancy}`);
  approxEqual(
    softSol.costs.objectiveReconciledTotal,
    softSol.costs.totalOperatingCost + softSol.costs.terminalSlackPenaltyCost,
    0.05,
    'soft slack reconciliation'
  );
});

test('audit fix 3: binary grid mutex prevents simultaneous import/export pass-through arbitrage when exportRate > importRate', async () => {
  const steps = [{ ts: '2026-05-01T00:00:00Z', genKw: 0, loadKw: 0, importRate: 5, exportRate: 10 }];
  const noMutex = await solveDispatchHorizon({
    steps,
    capacityKwh: 100,
    maxChargeKw: 20,
    maxDischargeKw: 20,
    initialSocPct: 50,
    terminalSocTargetPct: 50,
    maxGridImportKw: 50,
    maxGridExportKw: 50,
    demandChargePerKwMonth: 0,
    enforceNoSimultaneous: false,
  });
  assert.ok(noMutex.validation.maxSimultaneousGridKw > 40, 'Unconstrained LP should exploit pass-through arbitrage');

  const withMutex = await solveDispatchHorizon({
    steps,
    capacityKwh: 100,
    maxChargeKw: 20,
    maxDischargeKw: 20,
    initialSocPct: 50,
    terminalSocTargetPct: 50,
    maxGridImportKw: 50,
    maxGridExportKw: 50,
    demandChargePerKwMonth: 0,
    enforceNoSimultaneous: true,
  });
  assert.equal(withMutex.validation.valid, true);
  assert.equal(withMutex.validation.maxSimultaneousGridKw, 0);
  assert.ok(withMutex.schedule[0].gridImportKw === 0 || withMutex.schedule[0].gridExportKw === 0);
});

test('audit fix 4: invalid initialSocPct throws clear validation error and realized grid breach triggers emergency discharge + flagging', async () => {
  const steps = [{ ts: '2026-05-01T00:00:00Z', genKw: 0, loadKw: 10, importRate: 8, exportRate: 0 }];
  await assert.rejects(
    () => solveDispatchHorizon({ steps, capacityKwh: 100, minSocPct: 20, maxSocPct: 80, initialSocPct: 10 }),
    /INVALID_INITIAL_SOC|initialSocPct/i
  );

  // Rolling horizon with huge unexpected load spike exceeding maxGridImportKw + maxDischargeKw
  const realized = [
    { ts: '2026-05-01T00:00:00Z', genKw: 0, loadKw: 90, importRate: 10, exportRate: 0 },
    { ts: '2026-05-01T01:00:00Z', genKw: 0, loadKw: 10, importRate: 8, exportRate: 0 },
  ];
  const roll = await runRollingHorizonDispatch({
    realizedSteps: realized,
    forecastProvider: (t, h) => realized.slice(t, t + h).map((r) => ({ ...r, loadKw: 10 })), // bad forecast expects 10 kW!
    horizonHours: 2,
    capacityKwh: 100,
    maxChargeKw: 20,
    maxDischargeKw: 20,
    minSocPct: 15,
    maxSocPct: 95,
    initialSocPct: 50,
    maxGridImportKw: 30, // 90 - 20 = 70 kW > 30 kW even after emergency discharge!
  });
  assert.equal(roll.realizedLimitsRespected, false);
  assert.equal(roll.emergencyMitigations, 1);
  assert.equal(roll.realizedGridViolationCount, 1);
  assert.equal(roll.realizedGridViolations[0].constraint, 'realized_grid_import_limit');
  assert.equal(roll.realizedGridViolations[0].emergencyDischargeAttempted, true);
  approxEqual(roll.timeline[0].batteryKw, -20, 1e-2, 'emergency discharge maxed at -20 kW');
});
