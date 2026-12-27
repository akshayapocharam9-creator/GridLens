/**
 * Pure, zero-dependency Cross-Site Adaptation module
 * for GridLens Phase 6D Stage 2F (Workstream B).
 *
 * Implements leakage-safe transfer learning paradigms between renewable sites
 * (tested on PVDAQ 2107 Arbuckle CA fixed-tilt <-> PVDAQ 9068 Kersey CO 1-axis tracker):
 *  1. Zero-shot source transfer (`K = 0` target samples)
 *  2. 1-parameter offset calibration (`y_hat = y_src + b`)
 *  3. 2-parameter shrinkage affine calibration (`y_hat = a * y_src + b`, shrunk toward `(1, 0)`)
 *  4. Prior-anchored residual Ridge fine-tuning:
 *       min_{db, dw} sum_i (y_i - (y_src(x_i) + db + dw^T z_i))^2 + alpha * ||dw||^2
 *     in the source model's exact standardized coordinate frame `z_i = (x_i - mu_src) / std_src`.
 *     Exact interpolation: alpha -> inf gives zero-shot; alpha -> 0 gives target-fitted correction.
 *  5. Exact algebraic asymmetry decomposition (`diagnoseTransferAsymmetry`):
 *     computes per-feature standardized shift and exact mean-bias contribution
 *     `delta_bias_j = w_src[j] * (mu_tgt[j] - mu_src[j]) / std_src[j]`.
 *
 * Zero target-test leakage: callers pass ONLY target training/calibration slices to fit*.
 */

import { clamp, round } from './physics.js';
import { solveLinearSystem } from './forecasting.js';

function mean(arr) {
  return arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : 0;
}

function std(arr, mu = null) {
  if (arr.length < 2) return 0;
  const m = mu ?? mean(arr);
  return Math.sqrt(arr.reduce((s, x) => s + (x - m) ** 2, 0) / arr.length);
}

/**
 * 1-parameter mean-bias offset calibration on limited target training/calibration data.
 */
export function fitOffsetCalibration(sourcePreds, targetActuals) {
  if (!sourcePreds.length || sourcePreds.length !== targetActuals.length) {
    throw new Error('fitOffsetCalibration requires non-empty equal-length arrays');
  }
  const offset = mean(targetActuals.map((y, i) => y - sourcePreds[i]));
  return {
    method: 'offset_calibration_1param',
    samples: sourcePreds.length,
    offset,
    predict(srcPred) {
      return srcPred + offset;
    },
  };
}

/**
 * 2-parameter shrinkage affine calibration: y_cal = a * y_src + b.
 * Regularizes `(a - 1)` with penalty `lambdaSlope` so tiny calibration slices (e.g. 7d)
 * smoothly shrink back toward identity slope instead of overfitting noise.
 */
export function fitAffineCalibration(sourcePreds, targetActuals, { lambdaSlope = 2.0 } = {}) {
  const n = sourcePreds.length;
  if (n < 6 || n !== targetActuals.length) {
    throw new Error('fitAffineCalibration requires >= 6 paired samples');
  }
  const xBar = mean(sourcePreds);
  const yBar = mean(targetActuals);
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = sourcePreds[i] - xBar;
    sxx += dx * dx;
    sxy += dx * (targetActuals[i] - yBar);
  }
  // Closed-form solution for min sum (y_i - (a x_i + b))^2 + lambdaSlope * (a - 1)^2
  const a = clamp((sxy + lambdaSlope * 1.0) / (sxx + lambdaSlope), 0.25, 2.0);
  const b = yBar - a * xBar;

  return {
    method: 'affine_calibration_2param',
    samples: n,
    lambdaSlope,
    slope: a,
    intercept: b,
    predict(srcPred) {
      return a * srcPred + b;
    },
  };
}

/**
 * Prior-anchored residual Ridge fine-tuning in the source model's standardized space:
 *   y_adapt(x) = y_src(x) + deltaIntercept + sum_j deltaWeights[j] * ((x[j] - mu_src[j]) / std_src[j])
 *
 * Uses source `means`/`stds` so features with little variance in a short target window
 * (e.g., 7 days of constant season temperature) remain well-conditioned and safely shrink to 0.
 */
export function fitPriorAnchoredRidge(
  targetX,
  targetY,
  sourceModel,
  { lambda = 20.0, adaptIntercept = true } = {}
) {
  const n = targetX.length;
  const p = sourceModel.weights.length;
  if (n < 6 || n !== targetY.length) {
    throw new Error('fitPriorAnchoredRidge requires >= 6 paired target training samples');
  }

  const residuals = targetY.map((y, i) => y - sourceModel.predict(targetX[i]));
  const rMean = adaptIntercept ? mean(residuals) : 0;

  const Z = targetX.map((row) =>
    row.map((v, j) => (v - sourceModel.means[j]) / (sourceModel.stds[j] || 1))
  );
  const zMeans = adaptIntercept
    ? Array.from({ length: p }, (_, j) => mean(Z.map((r) => r[j])))
    : new Array(p).fill(0);

  // Build (Z_c^T Z_c + lambda * I) and Z_c^T r_c
  const ztz = Array.from({ length: p }, () => new Array(p).fill(0));
  const ztr = new Array(p).fill(0);
  for (let i = 0; i < n; i += 1) {
    const rc = residuals[i] - rMean;
    for (let j = 0; j < p; j += 1) {
      const zj = Z[i][j] - zMeans[j];
      ztr[j] += zj * rc;
      for (let k = j; k < p; k += 1) {
        ztz[j][k] += zj * (Z[i][k] - zMeans[k]);
      }
    }
  }
  for (let j = 0; j < p; j += 1) {
    ztz[j][j] += lambda;
    for (let k = 0; k < j; k += 1) ztz[j][k] = ztz[k][j];
  }

  const deltaWeights = solveLinearSystem(ztz, ztr);
  const deltaIntercept = rMean - deltaWeights.reduce((s, w, j) => s + w * zMeans[j], 0);

  return {
    method: 'prior_anchored_ridge_finetune',
    samples: n,
    lambda,
    deltaIntercept,
    deltaWeights,
    effectiveWeights: sourceModel.weights.map((w, j) => w + deltaWeights[j]),
    predict(row) {
      let val = sourceModel.predict(row) + deltaIntercept;
      for (let j = 0; j < p; j += 1) {
        val += deltaWeights[j] * ((row[j] - sourceModel.means[j]) / (sourceModel.stds[j] || 1));
      }
      return val;
    },
  };
}

/**
 * Exact algebraic decomposition of mean-prediction shift and feature shift
 * between a source training distribution and a target evaluation distribution.
 * Explains WHY zero-shot transfer behaves asymmetrically (e.g. 2107->9068 vs 9068->2107)!
 */
export function diagnoseTransferAsymmetry({
  sourceName,
  targetName,
  sourceTrainX,
  targetTrainX,
  targetTestX,
  sourceTrainY,
  targetTestY,
  featureNames,
  sourceModel,
  targetModel = null,
}) {
  const p = featureNames.length;
  const srcPredTest = targetTestX.map((x) => sourceModel.predict(x));
  const actualBias = mean(srcPredTest.map((yh, i) => yh - targetTestY[i]));
  const srcTrainMeanY = mean(sourceTrainY);
  const tgtTestMeanY = mean(targetTestY);

  const features = [];
  let sumWeightDeltaZ = 0;
  for (let j = 0; j < p; j += 1) {
    const sVals = sourceTrainX.map((r) => r[j]);
    const tTrVals = targetTrainX.map((r) => r[j]);
    const tTeVals = targetTestX.map((r) => r[j]);
    const muS = sourceModel.means[j];
    const sdS = sourceModel.stds[j] || 1;
    const muTTe = mean(tTeVals);
    const sdTTe = std(tTeVals, muTTe);
    const zShift = (muTTe - muS) / sdS;
    const wSrc = sourceModel.weights[j];
    const wTgt = targetModel ? targetModel.weights[j] : null;
    const biasContribution = wSrc * zShift;
    sumWeightDeltaZ += biasContribution;
    features.push({
      name: featureNames[j],
      sourceTrainMean: round(mean(sVals), 4),
      targetTrainMean: round(mean(tTrVals), 4),
      targetTestMean: round(muTTe, 4),
      targetTestStd: round(sdTTe, 4),
      zShiftTestVsSourceTrain: round(zShift, 3),
      sourceWeight: round(wSrc, 4),
      targetWeight: wTgt !== null ? round(wTgt, 4) : null,
      weightDiff: wTgt !== null ? round(wTgt - wSrc, 4) : null,
      meanPredShiftContrib: round(biasContribution, 4),
    });
  }

  features.sort((a, b) => Math.abs(b.meanPredShiftContrib) - Math.abs(a.meanPredShiftContrib));

  // Verify exact algebraic identity: E[y_hat_src(X_tgt)] - E[y_src_train] == sum_j w_src[j] * zShift_j
  const meanSrcPredOnTgt = mean(srcPredTest);
  const identityError = Math.abs((meanSrcPredOnTgt - srcTrainMeanY) - sumWeightDeltaZ);

  return {
    direction: `${sourceName} -> ${targetName}`,
    sourceTrainMeanY: round(srcTrainMeanY, 4),
    targetTestMeanY: round(tgtTestMeanY, 4),
    meanZeroShotPredOnTargetTest: round(meanSrcPredOnTgt, 4),
    actualMeanBiasOnTargetTest: round(actualBias, 4),
    explainedPredShiftFromCovariates: round(sumWeightDeltaZ, 4),
    identityResidual: round(identityError, 6),
    domainShiftGap: round(meanSrcPredOnTgt - tgtTestMeanY - (srcTrainMeanY - tgtTestMeanY), 4),
    topDrivers: features.slice(0, 6),
    allFeatures: features,
  };
}
