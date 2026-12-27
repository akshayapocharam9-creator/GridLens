/**
 * Pure, zero-dependency Causal Distribution Shift & Drift Monitoring module
 * for GridLens Phase 6D Stage 2E.
 *
 * Explicitly separates three signal spaces to guarantee zero data leakage:
 *  1. `computeIssuanceInputShift()`   — strictly forecast-time covariates & regime shares (<= originMs)
 *  2. `computeCausalResidualDrift()`  — strictly past realized residuals (tau <= originMs - 1h)
 *  3. `computeRetrospectiveShiftSummary()` — post-hoc eval-only comparison between partitions
 */

import { clamp, round } from './physics.js';

function mean(arr) {
  return arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : null;
}

function std(arr, mu = null) {
  if (arr.length < 2) return null;
  const m = mu ?? mean(arr);
  const v = arr.reduce((s, x) => s + (x - m) ** 2, 0) / (arr.length - 1);
  return Math.sqrt(v);
}

/**
 * Total Variation Distance (TVD) between two discrete regime count maps:
 *   TVD = 0.5 * Σ |p_ref(r) - p_cur(r)| in [0, 1].
 */
export function computeRegimeFrequencyShift(refCounts, curCounts) {
  const keys = new Set([...Object.keys(refCounts || {}), ...Object.keys(curCounts || {})]);
  const refTotal = Object.values(refCounts || {}).reduce((s, v) => s + v, 0);
  const curTotal = Object.values(curCounts || {}).reduce((s, v) => s + v, 0);
  if (!refTotal || !curTotal) {
    return { valid: false, tvd: null, perRegimeDeltaPct: {} };
  }
  let l1 = 0;
  const perRegimeDeltaPct = {};
  for (const k of keys) {
    const pRef = (refCounts[k] || 0) / refTotal;
    const pCur = (curCounts[k] || 0) / curTotal;
    l1 += Math.abs(pCur - pRef);
    perRegimeDeltaPct[k] = round((pCur - pRef) * 100, 2);
  }
  return {
    valid: true,
    refTotal,
    curTotal,
    tvd: round(0.5 * l1, 4),
    perRegimeDeltaPct,
  };
}

/**
 * Population Stability Index (PSI) using fixed quantile-like reference bin edges.
 * Standard heuristics: <0.10 negligible, 0.10-0.25 moderate, >=0.25 major shift.
 */
export function computePsi(refValues, curValues, numBins = 10) {
  const rv = refValues.filter(Number.isFinite).sort((a, b) => a - b);
  const cv = curValues.filter(Number.isFinite);
  if (rv.length < numBins * 2 || cv.length < 10) return null;

  const edges = [];
  for (let b = 1; b < numBins; b += 1) {
    edges.push(rv[Math.floor((rv.length * b) / numBins)]);
  }
  const binOf = (x) => {
    for (let i = 0; i < edges.length; i += 1) {
      if (x <= edges[i]) return i;
    }
    return edges.length;
  };

  const rc = new Array(numBins).fill(0);
  const cc = new Array(numBins).fill(0);
  for (const x of rv) rc[binOf(x)] += 1;
  for (const x of cv) cc[binOf(x)] += 1;

  const eps = 1e-4;
  let psi = 0;
  for (let b = 0; b < numBins; b += 1) {
    const p = Math.max(eps, rc[b] / rv.length);
    const q = Math.max(eps, cc[b] / cv.length);
    psi += (q - p) * Math.log(q / p);
  }
  return round(psi, 4);
}

/**
 * 1. CAUSAL issuance-time input distribution shift (zero target observations used!).
 * Compares forecast covariates & forecast-time regime mix against training reference.
 */
export function computeIssuanceInputShift({
  refSeries, // { irradiance: [], tempC: [], regimeCounts: {} }
  curSeries, // { irradiance: [], tempC: [], regimeCounts: {} }
}) {
  const irrRefM = mean(refSeries.irradiance.filter(Number.isFinite));
  const irrCurM = mean(curSeries.irradiance.filter(Number.isFinite));
  const irrRefS = std(refSeries.irradiance.filter(Number.isFinite), irrRefM);

  const tmpRefM = mean(refSeries.tempC.filter(Number.isFinite));
  const tmpCurM = mean(curSeries.tempC.filter(Number.isFinite));
  const tmpRefS = std(refSeries.tempC.filter(Number.isFinite), tmpRefM);

  const irrPsi = computePsi(refSeries.irradiance, curSeries.irradiance, 8);
  const tmpPsi = computePsi(refSeries.tempC, curSeries.tempC, 8);
  const regShift = computeRegimeFrequencyShift(refSeries.regimeCounts, curSeries.regimeCounts);

  const severity =
    (irrPsi !== null && irrPsi >= 0.25) || (tmpPsi !== null && tmpPsi >= 0.25) || (regShift.tvd !== null && regShift.tvd >= 0.20)
      ? 'major_shift'
      : (irrPsi !== null && irrPsi >= 0.10) || (tmpPsi !== null && tmpPsi >= 0.10) || (regShift.tvd !== null && regShift.tvd >= 0.10)
        ? 'moderate_shift'
        : 'stable';

  return {
    labelSpace: 'causal_issuance_inputs_only',
    severity,
    irradiance: {
      refMean: irrRefM !== null ? round(irrRefM, 2) : null,
      curMean: irrCurM !== null ? round(irrCurM, 2) : null,
      stdShiftZ: irrRefS && irrRefS > 0 ? round((irrCurM - irrRefM) / irrRefS, 3) : null,
      psi: irrPsi,
    },
    ambientTempC: {
      refMean: tmpRefM !== null ? round(tmpRefM, 2) : null,
      curMean: tmpCurM !== null ? round(tmpCurM, 2) : null,
      stdShiftZ: tmpRefS && tmpRefS > 0 ? round((tmpCurM - tmpRefM) / tmpRefS, 3) : null,
      psi: tmpPsi,
    },
    regimeFrequencyShift: regShift,
  };
}

/**
 * Two-sided Page-Hinkley change-point detector on an ordered residual stream.
 * Classifies drift into: 'none', 'sudden_shift' (fast jump), or 'gradual_drift'.
 */
export function detectPageHinkleyDrift(residuals, { delta = 5.0, lambda = 120.0, suddenWindow = 12 } = {}) {
  const vals = residuals.filter(Number.isFinite);
  if (vals.length < 24) {
    return { valid: false, driftDetected: false, driftType: 'insufficient_samples', changePoints: [] };
  }
  let mPos = 0, minPos = 0, sumPos = 0;
  let mNeg = 0, minNeg = 0, sumNeg = 0;
  const changePoints = [];
  let runningMean = 0;

  for (let i = 0; i < vals.length; i += 1) {
    const x = vals[i];
    runningMean = (runningMean * i + x) / (i + 1);
    sumPos += x - runningMean - delta;
    mPos = sumPos;
    if (mPos < minPos) minPos = mPos;

    sumNeg += runningMean - x - delta;
    mNeg = sumNeg;
    if (mNeg < minNeg) minNeg = mNeg;

    if (mPos - minPos > lambda || mNeg - minNeg > lambda) {
      const direction = (mPos - minPos > lambda) ? 'positive_bias_shift' : 'negative_bias_shift';
      // Classify sudden vs gradual using local jump magnitude
      const pre = vals.slice(Math.max(0, i - suddenWindow * 2), Math.max(1, i - suddenWindow));
      const post = vals.slice(Math.max(0, i - suddenWindow), i + 1);
      const jumpRatio = pre.length >= 4 && post.length >= 4
        ? Math.abs(mean(post) - mean(pre)) / Math.max(1, std(vals) || 1)
        : 0;
      changePoints.push({
        index: i,
        direction,
        kind: jumpRatio >= 1.0 ? 'sudden_shift' : 'gradual_drift',
        jumpStdRatio: round(jumpRatio, 3),
      });
      // Reset after alarm to allow subsequent detections
      sumPos = 0; minPos = 0; sumNeg = 0; minNeg = 0;
    }
  }

  return {
    valid: true,
    samples: vals.length,
    driftDetected: changePoints.length > 0,
    driftType: changePoints.length === 0
      ? 'none'
      : changePoints.some((c) => c.kind === 'sudden_shift')
        ? 'sudden_shift'
        : 'gradual_drift',
    alarmCount: changePoints.length,
    changePoints: changePoints.slice(0, 10),
  };
}

/**
 * 2. CAUSAL residual & temperature-performance drift monitor.
 * Caller MUST pass only residuals from timestamps strictly `< originMs`!
 */
export function computeCausalResidualDrift({
  baselineResiduals, // [{ err: pred - actual, tempC, poaWm2, powerKw }]
  recentResiduals,   // strictly past hours <= originMs - 1h
  tempSplitC = 25.0,
}) {
  const bErr = baselineResiduals.map((r) => r.err).filter(Number.isFinite);
  const cErr = recentResiduals.map((r) => r.err).filter(Number.isFinite);
  const rmseOf = (xs) => (xs.length ? Math.sqrt(xs.reduce((s, x) => s + x * x, 0) / xs.length) : null);

  const bBias = mean(bErr);
  const cBias = mean(cErr);
  const bRmse = rmseOf(bErr);
  const cRmse = rmseOf(cErr);
  const rmseRatio = bRmse && bRmse > 0 && cRmse !== null ? round(cRmse / bRmse, 3) : null;

  // Temperature-stratified yield (kW / (W/m²)) using strictly past observations
  const yieldStats = (rows, pred) => {
    const sub = rows.filter((r) => pred(r) && Number.isFinite(r.poaWm2) && r.poaWm2 >= 300 && Number.isFinite(r.powerKw));
    return sub.length >= 10 ? round(mean(sub.map((r) => r.powerKw / r.poaWm2)), 4) : null;
  };
  const coolRef = yieldStats(baselineResiduals, (r) => Number.isFinite(r.tempC) && r.tempC <= tempSplitC);
  const coolCur = yieldStats(recentResiduals, (r) => Number.isFinite(r.tempC) && r.tempC <= tempSplitC);
  const warmRef = yieldStats(baselineResiduals, (r) => Number.isFinite(r.tempC) && r.tempC > tempSplitC);
  const warmCur = yieldStats(recentResiduals, (r) => Number.isFinite(r.tempC) && r.tempC > tempSplitC);

  const ph = detectPageHinkleyDrift(cErr);

  return {
    labelSpace: 'causal_past_residuals_only',
    baselineSamples: bErr.length,
    recentSamples: cErr.length,
    biasKw: {
      baseline: bBias !== null ? round(bBias, 2) : null,
      recent: cBias !== null ? round(cBias, 2) : null,
      shift: bBias !== null && cBias !== null ? round(cBias - bBias, 2) : null,
    },
    rmseKw: {
      baseline: bRmse !== null ? round(bRmse, 2) : null,
      recent: cRmse !== null ? round(cRmse, 2) : null,
      ratio: rmseRatio,
    },
    temperaturePerformanceShift: {
      tempSplitC,
      coolYieldRef: coolRef,
      coolYieldCur: coolCur,
      warmYieldRef: warmRef,
      warmYieldCur: warmCur,
      warmYieldDropPct: warmRef && warmCur ? round(((warmCur - warmRef) / warmRef) * 100, 2) : null,
    },
    pageHinkley: ph,
    driftAlert: (rmseRatio !== null && rmseRatio >= 1.5) || ph.driftDetected,
  };
}

/**
 * 3. RETROSPECTIVE eval-only partition drift diagnostic (never used in operational prediction!).
 */
export function computeRetrospectiveShiftSummary({ refLabel, curLabel, refRows, curRows }) {
  const refIrr = refRows.map((r) => r.irradianceWm2).filter(Number.isFinite);
  const curIrr = curRows.map((r) => r.irradianceWm2).filter(Number.isFinite);
  const refTmp = refRows.map((r) => r.tempC).filter(Number.isFinite);
  const curTmp = curRows.map((r) => r.tempC).filter(Number.isFinite);
  const refRes = refRows.map((r) => r.err).filter(Number.isFinite);
  const curRes = curRows.map((r) => r.err).filter(Number.isFinite);
  const rmseOf = (xs) => (xs.length ? round(Math.sqrt(xs.reduce((s, x) => s + x * x, 0) / xs.length), 2) : null);
  const refCounts = refRows.reduce((a, r) => { a[r.regime] = (a[r.regime] || 0) + 1; return a; }, {});
  const curCounts = curRows.reduce((a, r) => { a[r.regime] = (a[r.regime] || 0) + 1; return a; }, {});
  return {
    labelSpace: 'retrospective_diagnostic_only',
    refLabel,
    curLabel,
    irradiancePsi: computePsi(refIrr, curIrr, 8),
    tempPsi: computePsi(refTmp, curTmp, 8),
    refRmseKw: rmseOf(refRes),
    curRmseKw: rmseOf(curRes),
    rmseGrowthFactor: rmseOf(refRes) > 0 && rmseOf(curRes) !== null ? round(rmseOf(curRes) / rmseOf(refRes), 3) : null,
    refBiasKw: refRes.length ? round(mean(refRes), 2) : null,
    curBiasKw: curRes.length ? round(mean(curRes), 2) : null,
    regimeFrequencyShift: computeRegimeFrequencyShift(refCounts, curCounts),
  };
}
