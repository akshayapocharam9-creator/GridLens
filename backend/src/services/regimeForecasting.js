/**
 * Offline research module for Phase 6D Stage 2D — Regime-Aware Solar Forecasting.
 *
 * Reuses existing `fitRidgeRegression` (forecasting.js) and `computeSolarElevationDeg`
 * (benchmarkForecast.js) WITHOUT modifying either module.
 *
 * Leakage guarantees:
 *  - Regime routing strictly uses `causal_forecast_time` buckets (`originMs` inputs only).
 *  - Mixture-of-Experts Ridge parameters fit STRICTLY on `train` samples.
 *  - Regime-gated blend weights (`w * physicsRidgeHd + (1-w) * seasonalNaive`) are selected
 *    STRICTLY on `validation` samples (zero test peeking!).
 *  - Regime-conditional split-conformal 90% intervals are calibrated STRICTLY on `validation`
 *    residuals (with global-validation fallback when a regime has <30 val samples).
 */

import { clamp, round } from './physics.js';
import { fitRidgeRegression } from './forecasting.js';

function quantile(arr, q) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[clamp(Math.floor(s.length * q), 0, s.length - 1)];
}

/**
 * Fit a global Ridge model plus independent per-causal-regime Mixture-of-Experts
 * Ridge models strictly on `trainRows`.
 * Falls back cleanly to `globalModel` when a regime bucket has insufficient samples
 * (`< minRegimeSamples`) to prevent overfitting small partitions.
 */
export function fitRegimeMoERidge({
  trainRows, // [{ bucket, feat, y }]
  lambda = 1.5,
  minRegimeSamples = 60,
}) {
  const globalModel = fitRidgeRegression(
    trainRows.map((r) => r.feat),
    trainRows.map((r) => r.y),
    lambda
  );

  const byBucket = new Map();
  for (const r of trainRows) {
    if (r.bucket === 'night') continue;
    if (!byBucket.has(r.bucket)) byBucket.set(r.bucket, []);
    byBucket.get(r.bucket).push(r);
  }

  const experts = {};
  const bucketStats = {};
  for (const [bucket, rows] of byBucket.entries()) {
    if (rows.length >= Math.max(minRegimeSamples, rows[0].feat.length + 10)) {
      experts[bucket] = fitRidgeRegression(rows.map((r) => r.feat), rows.map((r) => r.y), lambda);
      bucketStats[bucket] = { trainSamples: rows.length, mode: 'specialist_ridge' };
    } else {
      bucketStats[bucket] = { trainSamples: rows.length, mode: 'fallback_global_ridge' };
    }
  }

  return {
    globalModel,
    experts,
    bucketStats,
    predict(row) {
      if (row.bucket === 'night') return 0;
      const exp = experts[row.bucket];
      return exp ? exp.predict(row.feat) : globalModel.predict(row.feat);
    },
  };
}

/**
 * Fit validation-only static blend weights per causal forecast regime:
 *   pred = w * candidatePred + (1 - w) * fallbackPred
 * Grid-searches `w in {0.0, 0.25, 0.5, 0.75, 1.0}` minimizing RMSE strictly on `valRows`.
 * ZERO test-set tuning! Falls back to global validation weight when bucket has `< minValSamples`.
 */
export function fitValidationRegimeGate({
  valRows, // [{ bucket, candidatePred, fallbackPred, y }]
  grid = [0, 0.25, 0.5, 0.75, 1.0],
  minValSamples = 25,
}) {
  const pickBestW = (rows) => {
    let bestW = 1.0;
    let bestSse = Infinity;
    for (const w of grid) {
      let sse = 0;
      for (const r of rows) {
        const p = w * r.candidatePred + (1 - w) * r.fallbackPred;
        const e = p - r.y;
        sse += e * e;
      }
      if (sse < bestSse) {
        bestSse = sse;
        bestW = w;
      }
    }
    return bestW;
  };

  const daylightVal = valRows.filter((r) => r.bucket !== 'night');
  const globalW = pickBestW(daylightVal);

  const byBucket = new Map();
  for (const r of daylightVal) {
    if (!byBucket.has(r.bucket)) byBucket.set(r.bucket, []);
    byBucket.get(r.bucket).push(r);
  }

  const weights = {};
  const stats = {};
  for (const [bucket, rows] of byBucket.entries()) {
    if (rows.length >= minValSamples) {
      weights[bucket] = pickBestW(rows);
      stats[bucket] = { valSamples: rows.length, weightCandidate: weights[bucket], mode: 'regime_val_selected' };
    } else {
      weights[bucket] = globalW;
      stats[bucket] = { valSamples: rows.length, weightCandidate: globalW, mode: 'fallback_global_val_weight' };
    }
  }

  return {
    globalWeightCandidate: globalW,
    weights,
    stats,
    blend(bucket, candidatePred, fallbackPred) {
      if (bucket === 'night') return 0;
      const w = Object.prototype.hasOwnProperty.call(weights, bucket) ? weights[bucket] : globalW;
      return w * candidatePred + (1 - w) * fallbackPred;
    },
  };
}

/**
 * Calibrate regime-conditional split-conformal nominal 90% prediction intervals
 * STRICTLY on validation residuals (`|y - pred|`).
 * Uses global-daylight conformal radius if a regime has `< minValSamples`.
 */
export function fitRegimeConformalIntervals({
  valRows, // [{ bucket, pred, y }]
  coverageTarget = 0.90,
  minValSamples = 30,
}) {
  const daylight = valRows.filter((r) => r.bucket !== 'night');
  const globalAbs = daylight.map((r) => Math.abs(r.y - r.pred));
  const globalRadius = round(quantile(globalAbs, coverageTarget), 3);

  const byBucket = new Map();
  for (const r of daylight) {
    if (!byBucket.has(r.bucket)) byBucket.set(r.bucket, []);
    byBucket.get(r.bucket).push(Math.abs(r.y - r.pred));
  }

  const radii = {};
  const stats = {};
  for (const [bucket, absErrs] of byBucket.entries()) {
    if (absErrs.length >= minValSamples) {
      radii[bucket] = round(quantile(absErrs, coverageTarget), 3);
      stats[bucket] = { valSamples: absErrs.length, radiusKw: radii[bucket], mode: 'regime_conformal' };
    } else {
      radii[bucket] = globalRadius;
      stats[bucket] = { valSamples: absErrs.length, radiusKw: globalRadius, mode: 'fallback_global_conformal' };
    }
  }

  return {
    coverageTarget,
    globalRadiusKw: globalRadius,
    radii,
    stats,
    evaluate(testRows, { minBound = 0, maxBound = 982.3 } = {}) {
      let covered = 0;
      let widthSum = 0;
      const byRegime = {};
      for (const r of testRows) {
        const rad = r.bucket === 'night'
          ? 0
          : (Object.prototype.hasOwnProperty.call(radii, r.bucket) ? radii[r.bucket] : globalRadius);
        const lo = clamp(r.pred - rad, minBound, maxBound);
        const hi = clamp(r.pred + rad, minBound, maxBound);
        const hit = r.y >= lo && r.y <= hi;
        if (hit) covered += 1;
        const w = hi - lo;
        widthSum += w;
        if (!byRegime[r.bucket]) byRegime[r.bucket] = { n: 0, covered: 0, widthSum: 0 };
        byRegime[r.bucket].n += 1;
        if (hit) byRegime[r.bucket].covered += 1;
        byRegime[r.bucket].widthSum += w;
      }
      const n = testRows.length;
      return {
        samples: n,
        nominalCoverage: coverageTarget,
        picp: n ? round(covered / n, 4) : null,
        meanWidthKw: n ? round(widthSum / n, 2) : null,
        byRegime: Object.fromEntries(
          Object.entries(byRegime).map(([k, v]) => [k, {
            samples: v.n,
            picp: round(v.covered / v.n, 4),
            meanWidthKw: round(v.widthSum / v.n, 2),
          }])
        ),
      };
    },
  };
}
