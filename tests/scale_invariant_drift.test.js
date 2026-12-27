import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateScaleInvariantDrift,
  fitResidualScaleBaseline,
  normalizeResidualStream,
  runEwmaControlChart,
  runNormalizedPageHinkley,
  runRollingScaleRatioDetector,
  runTabularCusum,
  scoreDetectorPerformance,
} from '../backend/src/services/scaleInvariantDrift.js';
import { detectPageHinkleyDrift } from '../backend/src/services/driftMonitor.js';

function seededNoise(n, seed = 42) {
  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const u1 = Math.max(1e-9, rand());
    const u2 = rand();
    out.push(Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2));
  }
  return out;
}

test('exact scale invariance across 1 MW, 5 MW, and 10 MW equivalent signals', () => {
  const baseZ = seededNoise(300, 101).map((z) => z * 0.04); // 4% DC noise
  const streamZ = seededNoise(240, 202).map((z, i) => (i >= 100 ? z * 0.04 + 0.08 : z * 0.04)); // +8% DC shift at t=100

  const capacitiesKw = [1000, 5000, 10000];
  const modes = ['capacity_normalized', 'standardized_baseline', 'robust_rolling_mad'];

  for (const mode of modes) {
    const results = capacitiesKw.map((cap) => {
      const baseRows = baseZ.map((z, i) => ({ tsMs: i * 3600000, err: z * cap, bucket: 'clear' }));
      const streamRows = streamZ.map((z, i) => ({ tsMs: (300 + i) * 3600000, err: z * cap, bucket: 'clear' }));
      return evaluateScaleInvariantDrift({ baselineRows: baseRows, streamRows, dcCapacityKw: cap, normalization: mode });
    });

    for (const det of ['normalized_page_hinkley', 'tabular_cusum', 'ewma_control_chart', 'rolling_scale_ratio']) {
      const c1 = results[0].predictionErrorDrift.detectors[det];
      const c5 = results[1].predictionErrorDrift.detectors[det];
      const c10 = results[2].predictionErrorDrift.detectors[det];
      assert.equal(c1.confirmedEpisodeCount, c5.confirmedEpisodeCount, `${mode}/${det} 1MW vs 5MW count`);
      assert.equal(c1.confirmedEpisodeCount, c10.confirmedEpisodeCount, `${mode}/${det} 1MW vs 10MW count`);
      assert.equal(c1.firstConfirmedIdx, c5.firstConfirmedIdx, `${mode}/${det} 1MW vs 5MW idx`);
      assert.equal(c1.firstConfirmedIdx, c10.firstConfirmedIdx, `${mode}/${det} 1MW vs 10MW idx`);
      assert.equal(c1.confirmedEpisodeCount, 1, `${mode}/${det} should deduplicate unresolved shift into 1 episode`);
    }

    assert.equal(results[0].scaleInvarianceMetadata.refStdPctDc, results[2].scaleInvarianceMetadata.refStdPctDc);
    assert.equal(results[0].predictionErrorDrift.biasShiftPctDc, results[2].predictionErrorDrift.biasShiftPctDc);
  }

  // Verify legacy raw kW PH IS NOT scale invariant on the exact same stationary noise!
  const legacyNoisy = seededNoise(300, 303).map((z) => z * 0.04);
  const a1 = detectPageHinkleyDrift(legacyNoisy.map((z) => z * 1000)).alarmCount;
  const a10 = detectPageHinkleyDrift(legacyNoisy.map((z) => z * 10000)).alarmCount;
  assert.ok(a10 > a1, `Expected legacy raw kW PH alarms to inflate with scale (${a1} vs ${a10})`);
});

test('abrupt shift, gradual drift, variance inflation, recovery, and missing gaps', () => {
  const baseRows = seededNoise(300, 7).map((z, i) => ({ tsMs: i * 3600000, err: z * 10, bucket: 'clear' }));
  const baseline = fitResidualScaleBaseline(baseRows, { dcCapacityKw: 1000 });

  // 1. Stationary -> zero/minimal false alarms
  const statStream = seededNoise(250, 8).map((z, i) => ({ tsMs: i * 3600000, err: z * 10, bucket: 'clear' }));
  const statNorm = normalizeResidualStream(statStream, baseline, { mode: 'standardized_baseline' });
  assert.equal(runTabularCusum(statNorm).confirmedEpisodeCount, 0);
  assert.equal(runNormalizedPageHinkley(statNorm).confirmedEpisodeCount, 0);
  assert.equal(runEwmaControlChart(statNorm).confirmedEpisodeCount, 0);
  assert.equal(runRollingScaleRatioDetector(statNorm).confirmedEpisodeCount, 0);

  // 2. Temporary abrupt shift (t=80..160) with missing gap inside, followed by clean recovery (t=160..280)
  const tempRows = seededNoise(280, 9).map((z, i) => {
    if (i >= 110 && i <= 118) return { tsMs: i * 3600000, err: null, bucket: 'clear' }; // 9h gap
    const shift = (i >= 80 && i < 160) ? 30 : 0; // +3 sigma shift
    return { tsMs: i * 3600000, err: z * 10 + shift, bucket: 'clear' };
  });
  const tempNorm = normalizeResidualStream(tempRows, baseline, { mode: 'standardized_baseline' });
  const cusum = runTabularCusum(tempNorm, { recoveryWindow: 12 });
  const ph = runNormalizedPageHinkley(tempNorm, { recoveryWindow: 12 });
  assert.equal(cusum.missingSamples, 9);
  assert.equal(ph.missingSamples, 9);
  const pCusum = scoreDetectorPerformance(cusum, 80);
  assert.equal(pCusum.falsePositiveEpisodes, 0);
  assert.equal(pCusum.detected, true);
  assert.ok(pCusum.detectionDelaySamples <= 8, `Expected fast CUSUM detection, got ${pCusum.detectionDelaySamples}`);
  assert.equal(cusum.currentState, 'normal', 'CUSUM should recover cleanly after temporary shift ends');
  assert.equal(cusum.confirmedEpisodeCount, 1, 'Shift with gap must remain deduplicated as 1 episode');
  assert.equal(ph.currentState, 'normal', 'Normalized PH should recover cleanly after shift ends');

  // 3. Gradual ramp drift
  const rampRows = seededNoise(260, 10).map((z, i) => ({
    tsMs: i * 3600000,
    err: z * 10 + (i >= 60 ? Math.min(25, (i - 60) * 0.25) : 0),
    bucket: 'clear',
  }));
  const rampNorm = normalizeResidualStream(rampRows, baseline, { mode: 'standardized_baseline' });
  const ewma = runEwmaControlChart(rampNorm);
  assert.equal(scoreDetectorPerformance(ewma, 60).detected, true);
  assert.equal(ewma.confirmedEpisodeCount, 1);

  // 4. Zero-mean variance inflation (3x noise at t=100)
  const varRows = seededNoise(240, 11).map((z, i) => ({
    tsMs: i * 3600000,
    err: z * (i >= 100 ? 30 : 10),
    bucket: 'clear',
  }));
  const varNorm = normalizeResidualStream(varRows, baseline, { mode: 'standardized_baseline' });
  const sr = runRollingScaleRatioDetector(varNorm);
  assert.equal(scoreDetectorPerformance(sr, 100).detected, true);
});

test('strict prefix invariance (zero future leakage in drift state & classification)', () => {
  const baseRows = seededNoise(200, 12).map((z, i) => ({ tsMs: i * 3600000, err: z * 10, bucket: 'clear' }));
  const fullStream = seededNoise(200, 13).map((z, i) => ({
    tsMs: i * 3600000,
    err: z * 10 + (i >= 120 ? 500 : 0), // huge future shock after cutoff t=100
    bucket: 'clear',
  }));
  const prefix = fullStream.slice(0, 100);

  const rFull = evaluateScaleInvariantDrift({ baselineRows: baseRows, streamRows: fullStream, dcCapacityKw: 1000, normalization: 'robust_rolling_mad', includeTrace: true });
  const rPref = evaluateScaleInvariantDrift({ baselineRows: baseRows, streamRows: prefix, dcCapacityKw: 1000, normalization: 'robust_rolling_mad', includeTrace: true });

  for (const det of ['normalized_page_hinkley', 'tabular_cusum', 'ewma_control_chart', 'rolling_scale_ratio']) {
    const tFull = rFull.predictionErrorDrift.detectors[det].stateTrace.slice(0, 100);
    const tPref = rPref.predictionErrorDrift.detectors[det].stateTrace;
    assert.deepEqual(tPref, tFull, `Future shock leaked into ${det} state trace before t=100`);
  }
});
