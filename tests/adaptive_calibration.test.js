import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runAdaptiveConformalInference,
  runRollingConformal,
  runStaticConformal,
} from '../backend/src/services/adaptiveCalibration.js';

function makeStream(startMs, n, errAmp, bucket = 'clear_or_partly_cloudy') {
  return Array.from({ length: n }, (_, i) => ({
    tsMs: startMs + i * 3_600_000,
    bucket,
    pred: 300,
    y: 300 + (i % 2 === 0 ? errAmp : -errAmp),
  }));
}

test('rolling and adaptive conformal recover coverage after a sharp error-scale shift', () => {
  const t0 = Date.parse('2024-08-01T00:00:00Z');
  // Small errors in validation (20 kW), 3x larger errors in test (60 kW)
  const history = makeStream(t0, 200, 20);
  const testSet = makeStream(t0 + 200 * 3_600_000, 400, 60);

  const st = runStaticConformal({
    valDaylightAbsErrs: history.map((r) => Math.abs(r.y - r.pred)),
    testStream: testSet,
    coverageTarget: 0.90,
  });
  const rl = runRollingConformal({
    historyStream: history,
    testStream: testSet,
    windowHours: 168,
    revealLagSteps: 24,
    coverageTarget: 0.90,
  });
  const aci = runAdaptiveConformalInference({
    historyStream: history,
    testStream: testSet,
    windowHours: 168,
    revealLagSteps: 24,
    coverageTarget: 0.90,
    gamma: 0.05,
  });

  // Static interval misses EVERYTHING after 3x shift
  assert.equal(st.metrics.daylight.picp, 0);
  assert.ok(st.metrics.honestCoverageLabel.startsWith('UNDERCOVERED'));
  // Rolling and ACI recover majority of coverage strictly causally (with 24h lag!)
  assert.ok(rl.metrics.daylight.picp > 0.70, `Expected rolling PICP > 0.70, got ${rl.metrics.daylight.picp}`);
  assert.ok(aci.metrics.daylight.picp > 0.70, `Expected ACI PICP > 0.70, got ${aci.metrics.daylight.picp}`);
});

test('regime-conditional rolling conformal falls back cleanly when regime samples are sparse', () => {
  const t0 = Date.parse('2024-08-01T00:00:00Z');
  const history = makeStream(t0, 120, 30, 'cloudy_or_ramp');
  const testSet = makeStream(t0 + 120 * 3_600_000, 60, 30, 'rare_regime');
  const rl = runRollingConformal({
    historyStream: history,
    testStream: testSet,
    windowHours: 120,
    revealLagSteps: 24,
    regimeConditional: true,
    minRegimeSamples: 30,
  });
  // 24h reveal lag + 29 steps before rare_regime hits minRegimeSamples=30 -> exactly 53 fallbacks, 7 calibrated
  assert.equal(rl.regimeFallbackCount, 53);
  assert.equal(rl.metrics.daylight.picp, 1.0);
});
