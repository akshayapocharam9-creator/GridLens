/**
 * Pure, zero-dependency Dispatch Reliability & Decision-Focused Diagnostics module
 * for GridLens Phase 6D Stage 2F (Workstream C).
 *
 * Strictly causal & leakage-free:
 *  - `fitWeightedRidgeRegression()` uses known deterministic ToU tariff weights
 *    strictly on training rows (zero target or test leakage!).
 *  - `applyCausalPolicy()` uses only point predictions, naive lag-24, causal ACI
 *    radii, and strictly past-revealed bias residuals.
 *  - `diagnoseForecastDispatchLink()` computes exact correlations between daily
 *    forecast error characteristics (tariff-weighted bias, peak-hour RMSE,
 *    over-prediction share) and daily MILP dispatch delta vs seasonal naive.
 */

import { clamp, round } from './physics.js';
import { solveLinearSystem } from './forecasting.js';

function mean(arr) {
  return arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : 0;
}

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 4 || n !== ys.length) return null;
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const den = Math.sqrt(dx2 * dy2);
  return den > 1e-12 ? round(num / den, 4) : null;
}

/**
 * Sample-weighted Standardized Ridge Regression (closed-form, intercept unpenalized).
 * Used to test tariff-weighted training where peak export hours receive higher weight.
 */
export function fitWeightedRidgeRegression(trainX, trainY, sampleWeights, lambda = 1.5) {
  const n = trainX.length;
  const p = trainX[0].length;
  if (n < p + 2 || n !== trainY.length || n !== sampleWeights.length) {
    throw new Error('Invalid inputs for fitWeightedRidgeRegression');
  }
  const wSum = sampleWeights.reduce((s, w) => s + Math.max(0, w), 0);
  if (wSum <= 0) throw new Error('Sample weights must have positive sum');
  const wn = sampleWeights.map((w) => Math.max(0, w) / wSum * n);

  const means = new Array(p).fill(0);
  const stds = new Array(p).fill(0);
  for (let j = 0; j < p; j += 1) {
    let s = 0;
    for (let i = 0; i < n; i += 1) s += wn[i] * trainX[i][j];
    means[j] = s / n;
    let vs = 0;
    for (let i = 0; i < n; i += 1) vs += wn[i] * (trainX[i][j] - means[j]) ** 2;
    stds[j] = Math.sqrt(vs / n) || 1;
  }

  let yMean = 0;
  for (let i = 0; i < n; i += 1) yMean += wn[i] * trainY[i];
  yMean /= n;

  const xtx = Array.from({ length: p }, () => new Array(p).fill(0));
  const xty = new Array(p).fill(0);
  for (let i = 0; i < n; i += 1) {
    const z = trainX[i].map((v, j) => (v - means[j]) / stds[j]);
    const yc = trainY[i] - yMean;
    const wi = wn[i];
    for (let j = 0; j < p; j += 1) {
      xty[j] += wi * z[j] * yc;
      for (let k = j; k < p; k += 1) xtx[j][k] += wi * z[j] * z[k];
    }
  }
  for (let j = 0; j < p; j += 1) {
    xtx[j][j] += lambda;
    for (let k = 0; k < j; k += 1) xtx[j][k] = xtx[k][j];
  }

  const weights = solveLinearSystem(xtx, xty);
  return {
    intercept: yMean,
    weights,
    means,
    stds,
    lambda,
    predict(row) {
      let val = yMean;
      for (let j = 0; j < p; j += 1) val += weights[j] * ((row[j] - means[j]) / stds[j]);
      return val;
    },
  };
}

/**
 * Apply a causal forecast-to-dispatch post-processing policy across an ordered timeline.
 * `revealLagSteps = 24` ensures only past-revealed bias corrections touch timestamp `t`.
 */
export function buildCausalDispatchForecastSeries({
  predKw,
  naiveKw,
  actualKw,       // used ONLY strictly at index j <= t - revealLagSteps for bias correction!
  elevDeg,
  aciRadiusKw,
  maxBoundKw,
  policy,
  param = 0,
  revealLagSteps = 24,
  biasWindowHours = 336,
}) {
  const n = predKw.length;
  const out = new Array(n);

  // Precompute causal ACI reference width strictly from past widths (expanding median/mean)
  let widthSum = 0;
  let widthCount = 0;

  for (let t = 0; t < n; t += 1) {
    if (elevDeg[t] < -2.0) {
      out[t] = 0;
      continue;
    }
    const rad = Number.isFinite(aciRadiusKw[t]) ? aciRadiusKw[t] : 0;
    const meanPastWidth = widthCount >= 24 ? widthSum / widthCount : Math.max(rad, 1);

    let y = predKw[t];
    if (policy === 'point') {
      y = predKw[t];
    } else if (policy === 'conservative_lower_hedge') {
      // Hedge solar over-prediction using causal ACI radius scaled by k = param
      y = predKw[t] - param * rad;
    } else if (policy === 'uncertainty_gated_blend') {
      // Trust NWP when causal ACI radius <= ref width; shrink smoothly toward seasonal naive when uncertain!
      const refW = param > 0 ? param * meanPastWidth : meanPastWidth;
      const ratio = rad / Math.max(refW, 1e-6);
      const wNwp = clamp(1 - Math.max(0, ratio - 0.5), 0, 1);
      y = wNwp * predKw[t] + (1 - wNwp) * naiveKw[t];
    } else if (policy === 'causal_rolling_bias_correction') {
      // Subtract strictly past-revealed daylight mean bias (pred - actual) over trailing window
      const endExcl = Math.max(0, t - revealLagSteps + 1);
      const beg = Math.max(0, endExcl - biasWindowHours);
      let bSum = 0;
      let bCnt = 0;
      for (let j = beg; j < endExcl; j += 1) {
        if (elevDeg[j] >= -2.0) {
          bSum += predKw[j] - actualKw[j];
          bCnt += 1;
        }
      }
      const bias = bCnt >= 24 ? bSum / bCnt : 0;
      y = predKw[t] - bias;
    } else {
      throw new Error(`Unknown causal dispatch policy: ${policy}`);
    }

    if (rad > 0) {
      widthSum += rad;
      widthCount += 1;
    }
    out[t] = clamp(y, 0, maxBoundKw);
  }
  return out;
}

/**
 * Diagnose why a forecast model gains or loses MILP dispatch value vs seasonal naive.
 */
export function diagnoseForecastDispatchLink({
  actualKw,
  predKw,
  naiveKw,
  exportRates,
  exportCapKw,
  dailyDeltasVsNaive,
  peakRateThreshold = 0.12,
}) {
  const n = actualKw.length;
  const fullDays = Math.min(dailyDeltasVsNaive.length, Math.floor(n / 24));

  const tierStats = (filterFn) => {
    let sqP = 0, sqN = 0, biasP = 0, biasN = 0, overP = 0, cnt = 0;
    for (let t = 0; t < n; t += 1) {
      if (!filterFn(t)) continue;
      const ep = predKw[t] - actualKw[t];
      const en = naiveKw[t] - actualKw[t];
      sqP += ep * ep;
      sqN += en * en;
      biasP += ep;
      biasN += en;
      if (ep > 0) overP += 1;
      cnt += 1;
    }
    return cnt ? {
      hours: cnt,
      predRmseKw: round(Math.sqrt(sqP / cnt), 2),
      naiveRmseKw: round(Math.sqrt(sqN / cnt), 2),
      rmseSkillVsNaive: round(1 - Math.sqrt(sqP / cnt) / Math.max(Math.sqrt(sqN / cnt), 1e-6), 4),
      predBiasKw: round(biasP / cnt, 2),
      naiveBiasKw: round(biasN / cnt, 2),
      predOverpredictPct: round((overP / cnt) * 100, 1),
    } : { hours: 0 };
  };

  // Daily correlation features vs daily dispatch delta
  const dPredRmse = [];
  const dRmseAdv = [];
  const dPeakBias = [];
  const dExportExc = [];
  const dTariffWeightedErrAdv = [];
  const dDeltas = [];

  for (let d = 0; d < fullDays; d += 1) {
    let sqP = 0, sqN = 0, twP = 0, twN = 0, pBias = 0, pCnt = 0, exc = 0;
    for (let h = 0; h < 24; h += 1) {
      const t = d * 24 + h;
      const ep = predKw[t] - actualKw[t];
      const en = naiveKw[t] - actualKw[t];
      const r = exportRates[t];
      sqP += ep * ep;
      sqN += en * en;
      twP += r * ep * ep;
      twN += r * en * en;
      if (r >= peakRateThreshold) { pBias += ep; pCnt += 1; }
      if (actualKw[t] >= exportCapKw * 0.9) exc += 1;
    }
    dPredRmse.push(Math.sqrt(sqP / 24));
    dRmseAdv.push(Math.sqrt(sqN / 24) - Math.sqrt(sqP / 24)); // >0 means pred better RMSE
    dTariffWeightedErrAdv.push(twN - twP);                    // >0 means pred better tariff-weighted MSE
    dPeakBias.push(pCnt ? pBias / pCnt : 0);
    dExportExc.push(exc);
    dDeltas.push(dailyDeltasVsNaive[d]);
  }

  return {
    overall: tierStats(() => true),
    peakTariffHours: tierStats((t) => exportRates[t] >= peakRateThreshold),
    offPeakHours: tierStats((t) => exportRates[t] < peakRateThreshold),
    highExportHours: tierStats((t) => actualKw[t] >= exportCapKw * 0.9),
    dailyDeltaCorrelations: {
      corr_rmseAdvantage_vs_dispatchDelta: pearson(dRmseAdv, dDeltas),
      corr_tariffWeightedErrAdvantage_vs_dispatchDelta: pearson(dTariffWeightedErrAdv, dDeltas),
      corr_peakHourBias_vs_dispatchDelta: pearson(dPeakBias, dDeltas),
      corr_predRmse_vs_dispatchDelta: pearson(dPredRmse, dDeltas),
      corr_highExportHours_vs_dispatchDelta: pearson(dExportExc, dDeltas),
    },
  };
}
