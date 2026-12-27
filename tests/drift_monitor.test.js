import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCausalResidualDrift,
  computeIssuanceInputShift,
  computePsi,
  computeRegimeFrequencyShift,
  detectPageHinkleyDrift,
} from '../backend/src/services/driftMonitor.js';

test('computeRegimeFrequencyShift and computePsi distinguish identical vs shifted distributions', () => {
  const same = computeRegimeFrequencyShift({ clear: 50, cloudy: 50 }, { clear: 50, cloudy: 50 });
  assert.equal(same.tvd, 0);
  const diff = computeRegimeFrequencyShift({ clear: 80, cloudy: 20 }, { clear: 30, cloudy: 70 });
  assert.equal(diff.tvd, 0.5);

  const ref = Array.from({ length: 200 }, (_, i) => i * 0.5);
  const samePsi = computePsi(ref, ref, 8);
  assert.ok(samePsi < 0.01, `Expected near-zero PSI, got ${samePsi}`);
  const shifted = ref.map((x) => x + 80);
  assert.ok(computePsi(ref, shifted, 8) > 0.25);

  const iss = computeIssuanceInputShift({
    refSeries: { irradiance: ref, tempC: ref.map(() => 25), regimeCounts: { clear: 80, cloudy: 20 } },
    curSeries: { irradiance: shifted, tempC: ref.map(() => 10), regimeCounts: { clear: 20, cloudy: 80 } },
  });
  assert.equal(iss.labelSpace, 'causal_issuance_inputs_only');
  assert.equal(iss.severity, 'major_shift');
});

test('detectPageHinkleyDrift and computeCausalResidualDrift catch sudden step shifts', () => {
  const stable = Array.from({ length: 80 }, (_, i) => (i % 2 === 0 ? 3 : -3));
  assert.equal(detectPageHinkleyDrift(stable).driftDetected, false);

  const jumped = [
    ...Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 2 : -2)),
    ...Array.from({ length: 40 }, (_, i) => 60 + (i % 2 === 0 ? 2 : -2)),
  ];
  const ph = detectPageHinkleyDrift(jumped, { delta: 5, lambda: 100 });
  assert.equal(ph.driftDetected, true);
  assert.ok(ph.changePoints.length >= 1);

  const base = Array.from({ length: 30 }, () => ({ err: 5, tempC: 30, poaWm2: 700, powerKw: 450 }));
  const cur = Array.from({ length: 60 }, (_, i) => ({ err: i < 20 ? 5 : 40, tempC: 30, poaWm2: 700, powerKw: 400 }));
  const rd = computeCausalResidualDrift({ baselineResiduals: base, recentResiduals: cur });
  assert.equal(rd.labelSpace, 'causal_past_residuals_only');
  assert.ok(rd.rmseKw.ratio > 2);
  assert.equal(rd.driftAlert, true);
  assert.ok(rd.temperaturePerformanceShift.warmYieldDropPct < 0);
});
