import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createGridLensApp } from '../backend/src/server.js';
import { runAdaptiveConformalInference } from '../backend/src/services/adaptiveCalibration.js';
import { fitGradientBoostedTrees } from '../backend/src/services/advancedForecasting.js';

const HOUR_MS = 3_600_000;

test('ACI with 24h causal reveal lag applied to GBR ensemble is strictly prefix-invariant and recovers coverage', () => {
  const trainX = Array.from({ length: 120 }, (_, i) => [((i * 19) % 100) / 100, ((i * 31) % 100) / 100]);
  const trainY = trainX.map(([a, b]) => 100 + 200 * a + 50 * b);
  const gbr = fitGradientBoostedTrees(trainX, trainY, { nEstimators: 20, learningRate: 0.15, minLeaf: 10 });

  const mk = (len, scale, startIdx) => Array.from({ length: len }, (_, k) => {
    const i = startIdx + k;
    const x = [((i * 19) % 100) / 100, ((i * 31) % 100) / 100];
    const pred = gbr.predict(x);
    const noise = ((i % 7) - 3) * scale;
    return { tsMs: i * HOUR_MS, bucket: 'clear', pred, y: pred + noise };
  });

  const history = mk(120, 5, 120);
  const testSharpShift = mk(240, 28, 240); // 5.6x residual scale jump!

  const res = runAdaptiveConformalInference({
    historyStream: history, testStream: testSharpShift,
    windowHours: 168, revealLagSteps: 24, coverageTarget: 0.90, gamma: 0.03, minBound: 0, maxBound: 1000,
  });
  assert.equal(res.revealLagSteps, 24);
  assert.ok(res.metrics.daylight.picp >= 0.78, `Expected ACI to adapt sharply upward, got ${res.metrics.daylight.picp}`);

  // Prefix invariance: corrupt future test observations after index 100 - 24
  const checkT = 100;
  const corrupted = testSharpShift.map((r, idx) => (idx > checkT - 24 ? { ...r, y: r.y + 5000 } : r));
  const res2 = runAdaptiveConformalInference({
    historyStream: history, testStream: corrupted,
    windowHours: 168, revealLagSteps: 24, coverageTarget: 0.90, gamma: 0.03, minBound: 0, maxBound: 1000,
  });
  // At checkT, alphaT and quantile window must remain strictly unchanged -> compare finalAlphaT on truncated prefix
  const p1 = runAdaptiveConformalInference({
    historyStream: history, testStream: testSharpShift.slice(0, checkT + 1),
    windowHours: 168, revealLagSteps: 24, coverageTarget: 0.90, gamma: 0.03, minBound: 0, maxBound: 1000,
  });
  const p2 = runAdaptiveConformalInference({
    historyStream: history, testStream: corrupted.slice(0, checkT + 1),
    windowHours: 168, revealLagSteps: 24, coverageTarget: 0.90, gamma: 0.03, minBound: 0, maxBound: 1000,
  });
  assert.equal(p1.finalAlphaT, p2.finalAlphaT, 'Future observations within 24h lag must never change alphaT');
  assert.equal(p1.metrics.daylight.picp !== null && res2.metrics.daylight.picp !== null, true);
});

test('GET /api/intelligence/phase8b serves both real-world sites with zero violations, honest promotion gate, and no path leaks', async () => {
  const full = path.resolve('data/benchmarks/phase8b_aci_dispatch_results.json');
  if (!fs.existsSync(full)) return; // Skips only before benchmark script runs
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridlens-p8b-api-'));
  const app = createGridLensApp({
    env: { DB_PATH: path.join(dir, 'test.db'), WEATHER_API_ENABLED: 'false', LOG_LEVEL: 'error' },
    seedHours: 168,
  });
  const { url } = await app.listen(0, '127.0.0.1');
  try {
    const res = await fetch(`${url}/api/intelligence/phase8b`);
    assert.equal(res.status, 200);
    const raw = await res.text();
    assert.equal(raw.includes('OneDrive'), false);
    assert.equal(raw.includes('C:\\'), false);
    const json = JSON.parse(raw);
    assert.equal(json.rawDataExposed, false);
    assert.equal(json.autoPromoted, false);
    assert.ok(json.sites.pvdaq_2107);
    assert.ok(json.sites.pvdaq_9068);
    for (const site of Object.values(json.sites)) {
      for (const st of Object.values(site.dispatch.strategies)) {
        assert.equal(st.violations, 0, 'All guarded MILP runs must have 0 import/export violations');
      }
      assert.ok(site.calibration.ensemble_ridge_gbr.aci24hLag.daylightPicp > 0.8);
    }
    const fr = await fetch(`${url}/src/views/forecast.js`);
    await fr.arrayBuffer();
    assert.equal(fr.status, 200);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
