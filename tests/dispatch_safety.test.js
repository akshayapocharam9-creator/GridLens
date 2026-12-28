import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createGridLensApp } from '../backend/src/server.js';
import {
  applyPhysicsEnvelopeClamp,
  applyRealTimeExportSafetyGuard,
  applyRealTimeGridSafetyGuard,
  buildCausalElevationBiasCorrectedSeries,
  computeClearSkyGhiEnvelopeWm2,
  computePhysicalPvUpperBoundKw,
  getSolarElevationBin,
  summarizeSafetyGuardMetrics,
} from '../backend/src/services/dispatchSafety.js';

test('clear-sky envelope and physical PV upper bound obey night zero, monotonicity, and tracker headroom', () => {
  assert.equal(computeClearSkyGhiEnvelopeWm2(-5), 0);
  assert.equal(computeClearSkyGhiEnvelopeWm2(0), 0);
  const g10 = computeClearSkyGhiEnvelopeWm2(10);
  const g30 = computeClearSkyGhiEnvelopeWm2(30);
  const g60 = computeClearSkyGhiEnvelopeWm2(60);
  assert.ok(g10 > 0 && g10 < g30 && g30 < g60);

  const fixedLow = computePhysicalPvUpperBoundKw(8, { dcKw: 1000, acKw: 800, mount: 'fixed_25S' });
  const trackLow = computePhysicalPvUpperBoundKw(8, { dcKw: 1000, acKw: 800, mount: 'single_axis_tracker' });
  assert.ok(trackLow > fixedLow, 'Single-axis tracker must have greater low-sun headroom than fixed tilt');
  assert.equal(computePhysicalPvUpperBoundKw(-0.2, { dcKw: 1000, acKw: 800, mount: 'single_axis_tracker' }), 0);
  assert.equal(computePhysicalPvUpperBoundKw(0, { dcKw: 1000, acKw: 800, mount: 'fixed_25S' }), 0);
  assert.ok(computePhysicalPvUpperBoundKw(85, { dcKw: 1000, acKw: 800, mount: 'fixed_25S' }) <= 800);

  // Dusk hallucination clamp kills +45 kW phantom solar when sun is at/below horizon
  const clamped = applyPhysicsEnvelopeClamp({
    predKw: [45, 45, 12, 300],
    elevDeg: [-3, 0, 1.5, 45],
    dcKw: 4738,
    acKw: 3820,
    mount: 'single_axis_tracker',
  });
  assert.equal(clamped[0], 0);
  assert.equal(clamped[1], 0);
  assert.equal(clamped[2], 0, 'Sub-0.5% trickle below 5° elevation should snap cleanly to 0');
  assert.equal(clamped[3], 300);
});

test('causal elevation-bin bias correction is strictly prefix-invariant and targets dusk independently of midday', () => {
  const n = 200;
  const elevDeg = Array.from({ length: n }, (_, t) => {
    const h = t % 24;
    if (h === 17) return 6;  // dusk bin (0..10]
    if (h === 12) return 42; // mid bin (25..45]
    return -10;
  });
  assert.equal(getSolarElevationBin(-5), 0);
  assert.equal(getSolarElevationBin(6), 1);
  assert.equal(getSolarElevationBin(18), 2);
  assert.equal(getSolarElevationBin(35), 3);
  assert.equal(getSolarElevationBin(60), 4);

  const actualKw = elevDeg.map((e) => (e === 6 ? 10 : e === 42 ? 500 : 0));
  // Model over-predicts dusk by +45 kW (55 vs 10) while under-predicting midday by -50 kW (450 vs 500)
  const predKw = elevDeg.map((e) => (e === 6 ? 55 : e === 42 ? 450 : 0));

  const corr = buildCausalElevationBiasCorrectedSeries({
    predKw,
    actualKw,
    elevDeg,
    dcKw: 1000,
    acKw: 800,
    mount: 'single_axis_tracker',
    revealLagSteps: 24,
    windowHours: 336,
    minBinSamples: 4,
    damping: 0.9,
  });

  // Check late dusk index (enough revealed dusk samples) moved sharply down toward 10 kW
  const lateDuskIdx = 17 + 7 * 24; // t = 185
  assert.ok(corr[lateDuskIdx] < 22, `Expected dusk correction near 10-15 kW, got ${corr[lateDuskIdx]}`);
  // Check late midday index moved UP toward 500 kW (not dragged down by dusk bias!)
  const lateMidIdx = 12 + 7 * 24; // t = 180
  assert.ok(corr[lateMidIdx] > 480, `Expected midday correction near 495 kW, got ${corr[lateMidIdx]}`);

  // Strict causal prefix-invariance proof: corrupt future actualKw at j > lateDuskIdx - 24
  const corruptedActual = actualKw.slice();
  for (let j = lateDuskIdx - 23; j < n; j += 1) {
    corruptedActual[j] = 9999;
  }
  const corrPerturbed = buildCausalElevationBiasCorrectedSeries({
    predKw,
    actualKw: corruptedActual,
    elevDeg,
    dcKw: 1000,
    acKw: 800,
    mount: 'single_axis_tracker',
    revealLagSteps: 24,
    windowHours: 336,
    minBinSamples: 4,
    damping: 0.9,
  });
  for (let t = 0; t <= lateDuskIdx; t += 1) {
    assert.equal(corrPerturbed[t], corr[t], `Future leakage detected at t=${t}`);
  }
});

test('real-time export safety guard eliminates export-cap violations, clips discharge first, absorbs excess PV, and conserves BMS bounds', () => {
  const batteryCfg = {
    capacityKwh: 2000,
    maxPowerKw: 500,
    minSocPct: 10,
    maxSocPct: 90,
    roundTripEfficiency: 0.90,
    selfDischargePerHour: 0.0001,
  };

  // Case 1: maxDischargeKw == exportCapKw (500 kW) while realized PV unexpectedly hits 380 kW
  const step1 = applyRealTimeExportSafetyGuard({
    energyKwh: 1000,
    plannedChargeKw: 0,
    plannedDischargeKw: 500,
    realizedPvKw: 380,
    exportCapKw: 500,
    batteryCfg,
  });
  assert.equal(step1.wasUnguardedViolation, true);
  assert.equal(step1.isViolationAfterGuard, false);
  assert.equal(step1.exportedKw, 500);
  assert.equal(step1.dischargeKw, 120, 'Discharge must be clipped to export headroom (500 - 380 = 120 kW)');
  assert.equal(step1.clippedDischargeKw, 380);
  assert.equal(step1.curtailKw, 0, 'Clipping discharge avoids unnecessary PV curtailment');

  // Case 2: realized PV alone exceeds export cap (650 kW vs 500 kW cap) -> absorb 150 kW into battery before curtailing
  const step2 = applyRealTimeExportSafetyGuard({
    energyKwh: 1000,
    plannedChargeKw: 0,
    plannedDischargeKw: 200,
    realizedPvKw: 650,
    exportCapKw: 500,
    batteryCfg,
  });
  assert.equal(step2.wasUnguardedViolation, true);
  assert.equal(step2.isViolationAfterGuard, false);
  assert.equal(step2.dischargeKw, 0);
  assert.equal(step2.chargeKw, 150);
  assert.equal(step2.absorbedExcessKw, 150);
  assert.equal(step2.exportedKw, 500);
  assert.equal(step2.curtailKw, 0);

  // Case 3: battery nearly full, cannot absorb all excess PV -> curtails remainder cleanly with 0 export violation
  const step3 = applyRealTimeExportSafetyGuard({
    energyKwh: 1800, // already at 90% maxSocPct
    plannedChargeKw: 0,
    plannedDischargeKw: 0,
    realizedPvKw: 620,
    exportCapKw: 500,
    batteryCfg,
  });
  assert.equal(step3.isViolationAfterGuard, false);
  assert.equal(step3.exportedKw, 500);
  // Self-discharge frees ~0.19 kW of real charging headroom; absorbed + curtailed equals exact 120 kW excess
  assert.ok(Math.abs(step3.absorbedExcessKw + step3.curtailKw - 120) < 1e-4);
  assert.ok(step3.nextEnergyKwh <= 1800 + 1e-6);

  const summary = summarizeSafetyGuardMetrics([step1, step2, step3]);
  assert.equal(summary.unguardedViolations, 3);
  assert.equal(summary.guardedViolations, 0);
  assert.ok(Math.abs(summary.absorbedExcessKwh + summary.curtailedKwh - 270) < 0.02);
});

test('symmetric import + export safety guard clips charging, applies emergency discharge, and reports unmitigated load honestly', () => {
  const batteryCfg = {
    capacityKwh: 2000,
    maxChargeKw: 500,
    maxDischargeKw: 500,
    minSocPct: 15,
    maxSocPct: 95,
    roundTripEfficiency: 0.90,
    selfDischargePerHour: 0.0001,
  };

  // Case A (PVDAQ 2107 2 MWh regression): planned 500 kW charge at PV=0 with 300 kW import cap -> clip to 300 kW!
  const impClip = applyRealTimeGridSafetyGuard({
    energyKwh: 1000,
    plannedChargeKw: 500,
    plannedDischargeKw: 0,
    realizedPvKw: 0,
    realizedLoadKw: 0,
    exportCapKw: 500,
    importCapKw: 300,
    batteryCfg,
  });
  assert.equal(impClip.wasUnguardedImportViolation, true);
  assert.equal(impClip.isImportViolationAfterGuard, false);
  assert.equal(impClip.isViolationAfterGuard, false);
  assert.equal(impClip.chargeKw, 300);
  assert.equal(impClip.clippedChargeKw, 200);
  assert.equal(impClip.gridImportKw, 300);

  // Case B: High realized load (650 kW) with PV=100 kW and 300 kW import cap -> emergency discharge 250 kW
  const emDis = applyRealTimeGridSafetyGuard({
    energyKwh: 1000,
    plannedChargeKw: 100,
    plannedDischargeKw: 0,
    realizedPvKw: 100,
    realizedLoadKw: 650,
    exportCapKw: 500,
    importCapKw: 300,
    batteryCfg,
  });
  assert.equal(emDis.wasUnguardedImportViolation, true);
  assert.equal(emDis.isImportViolationAfterGuard, false);
  assert.equal(emDis.chargeKw, 0);
  assert.equal(emDis.clippedChargeKw, 100);
  assert.equal(emDis.dischargeKw, 250);
  assert.equal(emDis.emergencyDischargeKw, 250);
  assert.equal(emDis.gridImportKw, 300);

  // Case C: Extreme load (1000 kW) + battery at minSoC (300 kWh) -> honestly report unmitigated import excess
  const unmit = applyRealTimeGridSafetyGuard({
    energyKwh: 300,
    plannedChargeKw: 0,
    plannedDischargeKw: 0,
    realizedPvKw: 0,
    realizedLoadKw: 1000,
    exportCapKw: 500,
    importCapKw: 300,
    batteryCfg,
  });
  assert.equal(unmit.isImportViolationAfterGuard, true);
  assert.ok(unmit.unmitigatedImportExcessKw > 699, 'Must report exact unmitigated import excess when BMS is depleted');
  assert.equal(unmit.nextEnergyKwh, 300, 'Must never violate BMS minSocPct');

  // Case D: Simultaneous tight caps + mutual exclusion + null/Infinity limits safe
  const openLim = applyRealTimeGridSafetyGuard({
    energyKwh: 1000,
    plannedChargeKw: 400,
    plannedDischargeKw: 200,
    realizedPvKw: 50,
    realizedLoadKw: 20,
    exportCapKw: null,
    importCapKw: undefined,
    batteryCfg,
  });
  assert.equal(openLim.chargeKw, 400);
  assert.equal(openLim.dischargeKw, 0, 'Mutual exclusion must hold');
  assert.equal(openLim.isViolationAfterGuard, false);

  const summary = summarizeSafetyGuardMetrics([impClip, emDis, unmit, openLim]);
  assert.equal(summary.unguardedImportViolations, 3);
  assert.equal(summary.guardedImportViolations, 1);
  assert.equal(summary.guardedExportViolations, 0);
  assert.equal(summary.clippedChargeKwh, 300);
  assert.equal(summary.emergencyDischargeKwh, 250);
});

test('POST /api/storage/optimize backward compatibility & Phase 7B safety guard toggle + reliability summary', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridlens-p7b-'));
  const app = createGridLensApp({
    env: { DB_PATH: path.join(dir, 'test.db'), WEATHER_API_ENABLED: 'false', LOG_LEVEL: 'error' },
    seedHours: 168,
  });
  const { url } = await app.listen(0, '127.0.0.1');

  try {
    // 1. Default (toggle omitted) -> backward-compatible, no safetyGuard field attached
    const baseRes = await fetch(`${url}/api/storage/optimize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ windowHours: 48, batteryCapacityKwh: 120, maxPowerKw: 40 }),
    });
    assert.equal(baseRes.status, 200);
    const baseJson = await baseRes.json();
    assert.equal(baseJson.config.enableSymmetricSafetyGuard, false);
    assert.equal(baseJson.rollingForecastMilp.safetyGuard, undefined);
    assert.equal(baseJson.rollingForecastMilp.isOracleDiagnostic, false);

    // 2. Toggle enabled -> symmetric safety guard enforced & metrics returned
    const guardedRes = await fetch(`${url}/api/storage/optimize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        windowHours: 48,
        batteryCapacityKwh: 120,
        maxPowerKw: 40,
        maxGridImportKw: 120,
        maxGridExportKw: 50,
        enableSymmetricSafetyGuard: true,
      }),
    });
    assert.equal(guardedRes.status, 200);
    const guardedJson = await guardedRes.json();
    assert.equal(guardedJson.config.enableSymmetricSafetyGuard, true);
    assert.equal(guardedJson.rollingForecastMilp.safetyGuard.enabled, true);
    assert.equal(guardedJson.rollingForecastMilp.safetyGuard.guardedExportViolations, 0);
    assert.equal(guardedJson.rollingForecastMilp.isOracleDiagnostic, false);

    // 3. Reliability overview surfaces dispatchSafetyBenchmark with zero path/raw-row leakage
    const relRes = await fetch(`${url}/api/reliability/overview`);
    assert.equal(relRes.status, 200);
    const relText = await relRes.text();
    assert.equal(relText.includes('OneDrive'), false);
    assert.equal(relText.includes('C:\\'), false);
    const relJson = JSON.parse(relText);
    assert.ok(relJson.researchBenchmarks.dispatchSafetyBenchmark);
    assert.equal(relJson.researchBenchmarks.rawDataExposed, false);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
