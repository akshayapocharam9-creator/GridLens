/**
 * GridLens Phase 8 — Zero-Dependency Gradient Boosted Decision Stumps/Trees &
 * Validation-Weighted Ensemble Forecasting (Solar + Wind, Direct Multi-Horizon).
 *
 * Strictly causal & leakage-free:
 *  - Scalers, tree splits, and leaf residuals are fitted ONLY on training rows.
 *  - Ensemble mixing weights & conformal 90% half-widths are fitted ONLY on validation rows.
 *  - Zero future weather oracle features used; direct horizons (`1h`, `6h`, `24h`).
 */

import { clamp, round } from './physics.js';
import { fitRidgeRegression } from './forecasting.js';

/**
 * Fit a fast depth-2 regression tree (greedy MSE split using quantile thresholds)
 * to residuals `y`. Deterministic, zero external dependencies.
 */
function fitRegressionTreeDepth2(X, y, { maxThresholds = 12, minLeaf = 15 } = {}) {
  const n = y.length;
  const p = X[0].length;

  const meanY = (idxs) => {
    let s = 0;
    for (let i = 0; i < idxs.length; i += 1) s += y[idxs[i]];
    return idxs.length ? s / idxs.length : 0;
  };

  const findBestSplit = (idxs) => {
    const m = idxs.length;
    if (m < minLeaf * 2) return null;
    let totalSum = 0;
    for (let i = 0; i < m; i += 1) totalSum += y[idxs[i]];
    const parentScore = (totalSum * totalSum) / m;

    let bestGain = 1e-10;
    let best = null;

    for (let j = 0; j < p; j += 1) {
      const col = new Array(m);
      for (let i = 0; i < m; i += 1) col[i] = X[idxs[i]][j];
      const sorted = [...col].sort((a, b) => a - b);
      const step = Math.max(1, Math.floor(m / (maxThresholds + 1)));

      let prevThr = -Infinity;
      for (let k = step; k < m - minLeaf; k += step) {
        const thr = sorted[k];
        if (thr === prevThr) continue;
        prevThr = thr;
        let lSum = 0;
        let lCnt = 0;
        for (let i = 0; i < m; i += 1) {
          if (col[i] <= thr) {
            lSum += y[idxs[i]];
            lCnt += 1;
          }
        }
        const rCnt = m - lCnt;
        if (lCnt < minLeaf || rCnt < minLeaf) continue;
        const rSum = totalSum - lSum;
        const gain = (lSum * lSum) / lCnt + (rSum * rSum) / rCnt - parentScore;
        if (gain > bestGain) {
          bestGain = gain;
          best = { feature: j, threshold: thr };
        }
      }
    }
    return best;
  };

  const allIdx = Array.from({ length: n }, (_, i) => i);
  const rootSplit = findBestSplit(allIdx);
  if (!rootSplit) {
    const leafVal = meanY(allIdx);
    return { predict: () => leafVal };
  }

  const leftIdx = [];
  const rightIdx = [];
  for (const i of allIdx) {
    if (X[i][rootSplit.feature] <= rootSplit.threshold) leftIdx.push(i);
    else rightIdx.push(i);
  }

  const makeChild = (idxs) => {
    const sp = findBestSplit(idxs);
    if (!sp) {
      const v = meanY(idxs);
      return { predict: () => v };
    }
    const ll = [];
    const rr = [];
    for (const i of idxs) {
      if (X[i][sp.feature] <= sp.threshold) ll.push(i);
      else rr.push(i);
    }
    const lv = meanY(ll);
    const rv = meanY(rr);
    return { predict: (row) => (row[sp.feature] <= sp.threshold ? lv : rv) };
  };

  const leftNode = makeChild(leftIdx);
  const rightNode = makeChild(rightIdx);

  return {
    predict(row) {
      return row[rootSplit.feature] <= rootSplit.threshold ? leftNode.predict(row) : rightNode.predict(row);
    },
  };
}

/**
 * Deterministic L2 Gradient Boosted Regression Trees (depth 2).
 */
export function fitGradientBoostedTrees(trainX, trainY, {
  nEstimators = 35,
  learningRate = 0.12,
  maxThresholds = 12,
  minLeaf = 20,
} = {}) {
  const n = trainY.length;
  if (n < 50 || !trainX[0]?.length) {
    throw new Error('Insufficient training samples for Gradient Boosted Trees');
  }
  const initMean = trainY.reduce((s, v) => s + v, 0) / n;
  const preds = new Array(n).fill(initMean);
  const trees = [];

  for (let m = 0; m < nEstimators; m += 1) {
    const residuals = new Array(n);
    for (let i = 0; i < n; i += 1) residuals[i] = trainY[i] - preds[i];
    const tree = fitRegressionTreeDepth2(trainX, residuals, { maxThresholds, minLeaf });
    trees.push(tree);
    for (let i = 0; i < n; i += 1) {
      preds[i] += learningRate * tree.predict(trainX[i]);
    }
  }

  return {
    basePrediction: initMean,
    nEstimators,
    learningRate,
    predict(row) {
      let y = initMean;
      for (let m = 0; m < trees.length; m += 1) y += learningRate * trees[m].predict(row);
      return y;
    },
  };
}

/**
 * Compute validation-tuned convex combination weight `w * pA + (1 - w) * pB`
 * strictly on validation set (grid search in [0, 1], step 0.05). Zero test leakage.
 */
export function fitValidationEnsembleWeight(valActual, valPredA, valPredB) {
  let bestW = 0.5;
  let bestMse = Infinity;
  for (let k = 0; k <= 20; k += 1) {
    const w = k / 20;
    let se = 0;
    for (let i = 0; i < valActual.length; i += 1) {
      const e = w * valPredA[i] + (1 - w) * valPredB[i] - valActual[i];
      se += e * e;
    }
    const mse = se / Math.max(1, valActual.length);
    if (mse < bestMse) {
      bestMse = mse;
      bestW = w;
    }
  }
  return round(bestW, 2);
}

/**
 * Fit split-conformal symmetric 90% half-width strictly on validation residuals.
 */
export function fitConformalHalfWidth(valActual, valPred, coverage = 0.90) {
  if (!valActual.length) return 0;
  const absErrs = valActual.map((y, i) => Math.abs(y - valPred[i])).sort((a, b) => a - b);
  const idx = clamp(Math.ceil((absErrs.length + 1) * coverage) - 1, 0, absErrs.length - 1);
  return absErrs[idx];
}

export function evaluatePredictionsWithIntervals(actual, pred, baselineRmse, halfWidth, minBound = 0, maxBound = Infinity) {
  const n = actual.length;
  let sq = 0;
  let ae = 0;
  let bias = 0;
  let covered = 0;
  let widthSum = 0;
  for (let i = 0; i < n; i += 1) {
    const p = clamp(pred[i], minBound, maxBound);
    const e = p - actual[i];
    sq += e * e;
    ae += Math.abs(e);
    bias += e;
    const lo = clamp(p - halfWidth, minBound, maxBound);
    const hi = clamp(p + halfWidth, minBound, maxBound);
    if (actual[i] >= lo && actual[i] <= hi) covered += 1;
    widthSum += hi - lo;
  }
  const rmse = Math.sqrt(sq / n);
  const mae = ae / n;
  return {
    samples: n,
    rmseKw: round(rmse, 2),
    maeKw: round(mae, 2),
    biasKw: round(bias / n, 2),
    skillVsNaive: baselineRmse > 1e-6 ? round(1 - rmse / baselineRmse, 4) : null,
    picp90Pct: round((covered / n) * 100, 1),
    meanWidthKw: round(widthSum / n, 1),
  };
}

/**
 * Convenience helper fitting Ridge + GBR + Validation-Tuned Ensemble on one direct horizon.
 */
export function fitMultiModelHorizonSuite(trainX, trainY, valX, valY, { lambda = 1.5, gbrTrees = 35 } = {}) {
  const ridge = fitRidgeRegression(trainX, trainY, lambda);
  const gbr = fitGradientBoostedTrees(trainX, trainY, { nEstimators: gbrTrees, learningRate: 0.12, maxThresholds: 12, minLeaf: 20 });
  const valRidge = valX.map((r) => ridge.predict(r));
  const valGbr = valX.map((r) => gbr.predict(r));
  const wGbr = fitValidationEnsembleWeight(valY, valGbr, valRidge);
  return { ridge, gbr, wGbr };
}
