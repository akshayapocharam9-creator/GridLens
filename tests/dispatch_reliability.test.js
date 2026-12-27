import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCausalDispatchForecastSeries,
  diagnoseForecastDispatchLink,
  fitWeightedRidgeRegression,
} from '../backend/src/services/dispatchReliability.js';
import { fitRidgeRegression } from '../backend/src/services/forecasting.js';

test('fitWeightedRidgeRegression prioritizes high-tariff hours and matches unweighted when weights equal', () => {
  const X = Array.from({ length: 40 }, (_, i) => [i / 40, (i % 5) / 5]);
  // First 20 rows follow slope 1.0, last 20 rows follow slope 2.0 (simulating different peak-hour slope)
  const y = X.map((r, i) => (i < 20 ? 1.0 * r[0] : 2.0 * r[0]) + 0.1 * r[1]);
  const uw = fitRidgeRegression(X, y, 0.5);
  const eqW = fitWeightedRidgeRegression(X, y, X.map(() => 3), 0.5);
  assert.ok(Math.abs(uw.weights[0] - eqW.weights[0]) < 1e-6);

  const peakWeights = X.map((_, i) => (i >= 20 ? 10 : 1));
  const wt = fitWeightedRidgeRegression(X, y, peakWeights, 0.5);
  // Compare raw-unit slopes (w_j / std_j): unweighted bridges the jump (slope > 2.2); peak-weighted approaches true peak slope 2.0!
  const uwSlope0 = uw.weights[0] / uw.stds[0];
  const wtSlope0 = wt.weights[0] / wt.stds[0];
  assert.ok(
    Math.abs(wtSlope0 - 2.0) < Math.abs(uwSlope0 - 2.0),
    `Peak-weighted slope (${wtSlope0}) should be closer to 2.0 than unweighted (${uwSlope0})`
  );
});

test('buildCausalDispatchForecastSeries enforces night clamp and reveal lag causality', () => {
  const n = 100;
  const pred = new Array(n).fill(100);
  const naive = new Array(n).fill(80);
  const actual = Array.from({ length: n }, (_, i) => (i < 60 ? 60 : 500)); // huge jump at i=60
  const elev = new Array(n).fill(20);
  elev[0] = -10;
  const rad = new Array(n).fill(30);

  const bc1 = buildCausalDispatchForecastSeries({
    predKw: pred, naiveKw: naive, actualKw: actual, elevDeg: elev, aciRadiusKw: rad,
    maxBoundKw: 500, policy: 'causal_rolling_bias_correction', revealLagSteps: 24, biasWindowHours: 48,
  });
  assert.equal(bc1[0], 0, 'Night hour must clamp to 0');

  // Corrupting future actuals after t=59 must NOT affect predictions at t <= 82 (lag=24)
  const actualMod = actual.map((v, i) => (i >= 60 ? -9999 : v));
  const bc2 = buildCausalDispatchForecastSeries({
    predKw: pred, naiveKw: naive, actualKw: actualMod, elevDeg: elev, aciRadiusKw: rad,
    maxBoundKw: 500, policy: 'causal_rolling_bias_correction', revealLagSteps: 24, biasWindowHours: 48,
  });
  for (let t = 0; t <= 82; t += 1) {
    assert.equal(bc1[t], bc2[t], `Future actual leaked into bias correction at t=${t}`);
  }
  assert.notEqual(bc1[84], bc2[84], 'Past-revealed residual at i=60 should enter at t=84');

  const diag = diagnoseForecastDispatchLink({
    actualKw: actual.map(() => 100),
    predKw: pred.map((_, i) => 100 + (i % 3 === 0 ? 10 : -5)),
    naiveKw: naive,
    exportRates: actual.map((_, i) => ((i % 24) >= 16 && (i % 24) < 21 ? 0.18 : 0.04)),
    exportCapKw: 500,
    dailyDeltasVsNaive: [5, -2, 8, 1],
  });
  assert.ok(diag.peakTariffHours.hours > 0);
  assert.ok(diag.offPeakHours.hours > 0);
});
