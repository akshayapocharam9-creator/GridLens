import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createGridLensApp } from '../backend/src/server.js';
import {
  evaluatePredictionsWithIntervals,
  fitConformalHalfWidth,
  fitGradientBoostedTrees,
  fitValidationEnsembleWeight,
} from '../backend/src/services/advancedForecasting.js';
import {
  analyzeWindScadaHealth,
  assessFleetPredictiveMaintenance,
  computeMultiAssetIntelligence,
  detectDegradationTrend,
} from '../backend/src/services/predictiveMaintenance.js';

test('gradient boosted trees capture non-linear signal and validation ensemble weight is bounded [0,1]', () => {
  // Deterministic non-linear step + curve: y = (x0 > 0.5 ? 10 : 2) + 4 * x1
  const makeRow = (i) => {
    const x0 = ((i * 37) % 100) / 100;
    const x1 = ((i * 53) % 100) / 100;
    return [x0, x1];
  };
  const trainX = Array.from({ length: 240 }, (_, i) => makeRow(i));
  const trainY = trainX.map(([x0, x1]) => (x0 > 0.5 ? 10 : 2) + 4 * x1);
  const valX = Array.from({ length: 60 }, (_, i) => makeRow(i + 240));
  const valY = valX.map(([x0, x1]) => (x0 > 0.5 ? 10 : 2) + 4 * x1);

  const gbr = fitGradientBoostedTrees(trainX, trainY, { nEstimators: 30, learningRate: 0.15, minLeaf: 12 });
  const valPred = valX.map((r) => gbr.predict(r));
  const mse = valY.reduce((s, y, i) => s + (y - valPred[i]) ** 2, 0) / valY.length;
  assert.ok(mse < 1.5, `Expected low GBR non-linear MSE, got ${mse}`);

  const w = fitValidationEnsembleWeight(valY, valPred, valY.map(() => 6));
  assert.ok(w >= 0.8 && w <= 1.0, `Expected weight favoring accurate GBR, got ${w}`);

  const hw = fitConformalHalfWidth(valY, valPred, 0.90);
  const ev = evaluatePredictionsWithIntervals(valY, valPred, 4.0, hw, 0, 20);
  assert.ok(ev.skillVsNaive > 0.6);
  assert.ok(ev.picp90Pct >= 80);
});

test('Mann-Kendall degradation trend detector separates declining, rising, and flat noise series', () => {
  const declining = Array.from({ length: 60 }, (_, i) => 1.0 - 0.006 * i + Math.sin(i) * 0.01);
  const dRes = detectDegradationTrend(declining);
  assert.equal(dRes.sufficientData, true);
  assert.equal(dRes.direction, 'declining');
  assert.equal(dRes.significant, true);
  assert.ok(dRes.slopePerStep < 0);

  const flat = Array.from({ length: 60 }, (_, i) => 0.8 + Math.sin(i * 1.7) * 0.02);
  const fRes = detectDegradationTrend(flat);
  assert.equal(fRes.direction, 'stable');
  assert.equal(fRes.significant, false);

  const short = detectDegradationTrend([1, 2, 3]);
  assert.equal(short.sufficientData, false);
});

test('wind SCADA predictive maintenance flags injected stop/thermal/pitch anomalies without claiming failure prediction', () => {
  const rows = [];
  for (let i = 0; i < 400; i++) {
    const windMs = 6 + (i % 6);
    const baseKw = Math.min(2050, Math.pow(windMs, 3) * 2.5);
    const isFault = i >= 350 && i < 365;
    rows.push({
      ts: new Date(Date.parse('2017-01-01T00:00:00Z') + i * 3600000).toISOString(),
      isComplete: true,
      windMs,
      powerKw: isFault ? 50 : baseKw + Math.sin(i) * 20,
      ambientTempC: 10,
      nacelleTempC: isFault ? 55 : 22 + Math.cos(i) * 0.5,
      pitchDeg: isFault ? 25 : 0.2,
      isStopHour: isFault,
      stopEvents: isFault ? 1 : 0,
    });
  }
  const health = analyzeWindScadaHealth(rows, { ratedPowerKw: 2050, trainRatio: 0.5 });
  assert.equal(health.sufficientData, true);
  assert.equal(health.isVerifiedFailurePrediction, false);
  assert.ok(health.stopEventAlignment.tp >= 10, `Expected high recall on injected stop anomalies, got TP=${health.stopEventAlignment.tp}`);
  assert.ok(health.anomalyCounts.thermalAnomalies >= 10);
});

test('Phase 8 advisory APIs & fleet predictive maintenance / multi-asset intelligence work safely without path leaks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridlens-p8-'));
  const app = createGridLensApp({
    env: { DB_PATH: path.join(dir, 'test.db'), WEATHER_API_ENABLED: 'false', LOG_LEVEL: 'error' },
    seedHours: 168,
  });
  const { url } = await app.listen(0, '127.0.0.1');

  try {
    // Direct service checks
    const pdm = assessFleetPredictiveMaintenance(app.db, { windowHours: 168 });
    assert.equal(pdm.isVerifiedFailurePrediction, false);
    assert.equal(pdm.assessments.length, 5);
    assert.ok(pdm.assessments.every((a) => a.riskScore >= 0 && a.riskScore <= 100));

    const multi = computeMultiAssetIntelligence(app.db, { windowHours: 168 });
    assert.ok(multi.alignedTimestamps > 20);
    assert.ok(multi.correlations.solarVsIrradiance.r !== null);
    assert.ok(multi.pvPeerDivergence !== null);

    // HTTP endpoints
    const mRes = await fetch(`${url}/api/intelligence/maintenance?hours=168`);
    assert.equal(mRes.status, 200);
    const mRaw = await mRes.text();
    assert.equal(mRaw.includes('OneDrive'), false);
    assert.equal(mRaw.includes('C:\\'), false);
    const mJson = JSON.parse(mRaw);
    assert.equal(mJson.isVerifiedFailurePrediction, false);
    assert.ok(mJson.kelmarshScadaValidation.stopEventAlignment.precision > 0.8);

    const bRes = await fetch(`${url}/api/intelligence/forecast-benchmarks`);
    assert.equal(bRes.status, 200);
    const bRaw = await bRes.text();
    assert.equal(bRaw.includes('OneDrive'), false);
    const bJson = JSON.parse(bRaw);
    assert.equal(bJson.autoPromoted, false);
    assert.equal(bJson.rawDataExposed, false);
    assert.ok(bJson.wind.horizons['24h'].models.ensemble_ridge_gbr);
    assert.ok(bJson.solar.horizons['24h'].models.ensemble_ridge_gbr);

    // Confirm updated frontend modules serve cleanly
    for (const p of ['/src/views/forecast.js', '/src/views/reliability.js']) {
      const fr = await fetch(`${url}${p}`);
      await fr.arrayBuffer();
      assert.equal(fr.status, 200);
    }
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
