import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fitRegimeConformalIntervals,
  fitRegimeMoERidge,
  fitValidationRegimeGate,
} from '../backend/src/services/regimeForecasting.js';

test('fitRegimeMoERidge trains specialist models when sample count allows and falls back otherwise', () => {
  const mkRow = (bucket, x, y) => ({ bucket, feat: [x, x * 0.5], y });
  const trainRows = [];
  for (let i = 0; i < 80; i += 1) {
    trainRows.push(mkRow('clear_or_partly_cloudy', i, 10 + 2 * i));
  }
  for (let i = 0; i < 12; i += 1) {
    trainRows.push(mkRow('low_generation', i, 5 + i));
  }
  const moe = fitRegimeMoERidge({ trainRows, lambda: 0.1, minRegimeSamples: 60 });
  assert.equal(moe.bucketStats.clear_or_partly_cloudy.mode, 'specialist_ridge');
  assert.equal(moe.bucketStats.low_generation.mode, 'fallback_global_ridge');
  assert.equal(moe.predict({ bucket: 'night', feat: [50, 25] }), 0);
  const p = moe.predict({ bucket: 'clear_or_partly_cloudy', feat: [20, 10] });
  assert.ok(Math.abs(p - 50) < 1.0, `Expected specialist prediction ~50, got ${p}`);
});

test('fitValidationRegimeGate selects optimal weight strictly on validation rows and handles fallback', () => {
  const valRows = [];
  for (let i = 0; i < 30; i += 1) {
    // candidate perfect in clear sky, fallback terrible
    valRows.push({ bucket: 'clear_or_partly_cloudy', candidatePred: 100 + i, fallbackPred: 20, y: 100 + i });
    // fallback perfect in cloudy, candidate terrible
    valRows.push({ bucket: 'cloudy_or_ramp', candidatePred: 20, fallbackPred: 50 + i, y: 50 + i });
  }
  const gate = fitValidationRegimeGate({ valRows, minValSamples: 25 });
  assert.equal(gate.weights.clear_or_partly_cloudy, 1.0);
  assert.equal(gate.weights.cloudy_or_ramp, 0.0);
  assert.equal(gate.blend('night', 999, 999), 0);
  assert.equal(gate.blend('clear_or_partly_cloudy', 200, 10), 200);
  assert.equal(gate.blend('cloudy_or_ramp', 200, 10), 10);
});

test('fitRegimeConformalIntervals calibrates per-regime widths strictly from validation residuals', () => {
  const valRows = [];
  for (let i = 0; i < 40; i += 1) {
    valRows.push({ bucket: 'low_generation', pred: 20, y: 20 + (i % 2 === 0 ? 5 : -5) });
    valRows.push({ bucket: 'high_output_or_export_prone', pred: 500, y: 500 + (i % 2 === 0 ? 80 : -80) });
  }
  const conf = fitRegimeConformalIntervals({ valRows, coverageTarget: 0.9, minValSamples: 30 });
  assert.ok(conf.radii.high_output_or_export_prone > conf.radii.low_generation);
  const evalOut = conf.evaluate([
    { bucket: 'night', pred: 0, y: 0 },
    { bucket: 'low_generation', pred: 20, y: 24 },
    { bucket: 'high_output_or_export_prone', pred: 500, y: 560 },
  ]);
  assert.equal(evalOut.picp, 1.0);
  assert.equal(evalOut.byRegime.night.meanWidthKw, 0);
});
