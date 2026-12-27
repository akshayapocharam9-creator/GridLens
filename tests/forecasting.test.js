import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../backend/src/db/database.js';
import { seedDatabase } from '../backend/src/db/seed.js';
import {
  computeForecastMetrics,
  fitRidgeRegression,
  runForecastEvaluation,
  solveLinearSystem,
} from '../backend/src/services/forecasting.js';

test('solveLinearSystem solves 3x3 exact system', () => {
  const A = [[2, 1, -1], [-3, -1, 2], [-2, 1, 2]];
  const b = [8, -11, -3];
  const x = solveLinearSystem(A, b);
  assert.ok(Math.abs(x[0] - 2) < 1e-9);
  assert.ok(Math.abs(x[1] - 3) < 1e-9);
  assert.ok(Math.abs(x[2] - -1) < 1e-9);
});

test('fitRidgeRegression recovers clean linear relationship accurately', () => {
  const X = [];
  const y = [];
  for (let i = 0; i < 40; i += 1) {
    const a = i * 0.5;
    const b = Math.sin(i);
    X.push([a, b]);
    y.push(3.5 + 2.0 * a - 1.5 * b);
  }
  const model = fitRidgeRegression(X, y, 0.001);
  const pred = model.predict([10, 0.5]);
  const expected = 3.5 + 2.0 * 10 - 1.5 * 0.5;
  assert.ok(Math.abs(pred - expected) < 0.05);
});

test('computeForecastMetrics handles solar zero-generation MAPE safety', () => {
  const m = computeForecastMetrics([0, 0, 20, 40], [0, 0, 22, 38], 50, 4.0);
  assert.equal(m.mae, 1);
  assert.ok(m.mapePct > 0 && m.mapePct < 20, 'MAPE must ignore zero nighttime denominators');
  assert.ok(m.r2 > 0.99);
  assert.ok(m.skillScore > 0);
});

test('runForecastEvaluation enforces strict chronological split and beats naive baseline on solar', () => {
  const db = openDatabase(':memory:');
  seedDatabase(db, { reset: true, hours: 360, seed: 42, endTimeMs: Date.UTC(2026, 5, 15, 12) });
  const evalRes = runForecastEvaluation(db, { assetId: 'PV-NORTH-01', trainRatio: 0.75 });

  assert.equal(evalRes.split.strategy, 'chronological_no_shuffle');
  assert.ok(Date.parse(evalRes.split.trainRange.to) < Date.parse(evalRes.split.testRange.from), 'Test window must strictly follow train window');
  assert.equal(evalRes.leaderboard.length, 4);
  assert.equal(evalRes.bestModel.id, 'ridge_weather_lag', 'Weather-informed Ridge ML should outperform naive baselines');
  assert.ok(evalRes.bestModel.r2 > 0.85, `Expected strong solar R², got ${evalRes.bestModel.r2}`);
  assert.ok(evalRes.limitations.length >= 3);
  db.close();
});

test('runForecastEvaluation rejects battery assets cleanly', () => {
  const db = openDatabase(':memory:');
  seedDatabase(db, { reset: true, hours: 120 });
  assert.throws(() => runForecastEvaluation(db, { assetId: 'BESS-MAIN-01' }), /UNSUPPORTED_ASSET_TYPE|Forecasting applies/);
  db.close();
});

test('forecasting regression: skips misaligned lags across missing hour gaps and reports skippedDueToGaps', () => {
  const db = openDatabase(':memory:');
  db.prepare(`INSERT INTO assets (id, name, type, site_name, rated_capacity_kw, nominal_voltage_v, created_at) VALUES ('PV-GAP', 'PV Gap', 'solar', 'S', 50, 415, ?)`).run(new Date().toISOString());
  const ins = db.prepare(`INSERT INTO telemetry (asset_id, ts, power_kw, energy_kwh, irradiance_wm2, ambient_temp_c, cloud_cover_pct, data_quality, quality_flags, source) VALUES ('PV-GAP', ?, ?, ?, ?, 25, 10, 'valid', '[]', 'user_upload')`);
  for (let h = 0; h < 120; h += 1) {
    if (h >= 50 && h < 60) continue; // 10-hour missing window
    const ts = new Date(Date.UTC(2026, 0, 1) + h * 3_600_000).toISOString();
    const irr = (h % 24 >= 6 && h % 24 <= 18) ? 600 + ((h % 5) * 40) : 0;
    ins.run(ts, irr * 0.04, irr * 0.04, irr);
  }
  const res = runForecastEvaluation(db, { assetId: 'PV-GAP' });
  assert.ok(res.split.skippedDueToGaps > 0, 'Must skip and count misaligned rows after time gap');
  db.close();
});
