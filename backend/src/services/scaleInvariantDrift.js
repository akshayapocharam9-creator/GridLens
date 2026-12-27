/**
 * Pure, zero-dependency Scale-Invariant Causal Drift Detection module
 * for GridLens Phase 6D Stage 2F (Workstream A).
 *
 * Addresses Stage 2E's unnormalized Page-Hinkley limitation (2,243 alarms on
 * 4.7 MW PVDAQ 9068 under fixed 5 kW / 120 kW thresholds) by providing:
 *  1. Five explicit scale-normalization modes:
 *       - 'raw_kw'                        (legacy Stage 2E comparison anchor only)
 *       - 'capacity_normalized'           (r / P_dc)
 *       - 'standardized_baseline'         ((r - mu_ref) / sigma_ref, safe floor)
 *       - 'robust_rolling_mad'            ((r - med_roll) / (1.4826 * MAD_roll), causal)
 *       - 'adaptive_regime_standardized'  (per-regime baseline (mu_r, sigma_r) + global fallback)
 *  2. Strictly causal change-point & control-chart detectors with a 4-state
 *     lifecycle ('normal' -> 'warning' -> 'confirmed_drift' -> 'recovering' -> 'normal')
 *     and episode deduplication (no repeated alarms for the same unresolved event!).
 *  3. Exact prefix invariance (zero future data enters drift state or sudden/gradual
 *     classification) and explicit missing-observation gap handling.
 *  4. Separation of issuance-time feature-distribution drift (PSI/TVD) from
 *     past-residual prediction-error drift.
 *
 * NOTE: Threshold defaults follow standard statistical process control (SPC)
 * guidance (e.g., CUSUM k=0.5, h=4/6 sigma; EWMA lambda=0.05, L=2.5/3.0 sigma;
 * Page-Hinkley delta=0.25, lambda=6/12 sigma) and are NEVER tuned on held-out test sets.
 */

import { clamp, round } from './physics.js';
import { computeIssuanceInputShift } from './driftMonitor.js';

function mean(arr) {
  return arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : null;
}

function std(arr, mu = null) {
  if (arr.length < 2) return null;
  const m = mu ?? mean(arr);
  const v = arr.reduce((s, x) => s + (x - m) ** 2, 0) / (arr.length - 1);
  return Math.sqrt(v);
}

function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

function madSigma(arr, med = null) {
  if (arr.length < 2) return null;
  const m = med ?? median(arr);
  const devs = arr.map((x) => Math.abs(x - m));
  const mad = median(devs);
  return mad !== null ? 1.4826 * mad : null;
}

/**
 * Compute strictly frozen baseline residual statistics (global + per-regime).
 * Caller MUST pass only reference/training/validation residuals (never test!).
 */
export function fitResidualScaleBaseline(
  baselineRows,
  { dcCapacityKw = 1, minScaleFrac = 0.005, minRegimeSamples = 30 } = {}
) {
  const cap = Number.isFinite(dcCapacityKw) && dcCapacityKw > 0 ? dcCapacityKw : 1;
  const scaleFloorKw = Math.max(cap * minScaleFrac, 1e-6);

  const vals = baselineRows.map((r) => (typeof r === 'number' ? r : r?.err)).filter(Number.isFinite);
  const mu = vals.length ? mean(vals) : 0;
  const sdRaw = std(vals, mu);
  const sd = Math.max(sdRaw ?? scaleFloorKw, scaleFloorKw);
  const med = vals.length ? median(vals) : 0;
  const madRaw = madSigma(vals, med);
  const madS = Math.max(madRaw ?? sd, scaleFloorKw);
  const rmse = vals.length ? Math.sqrt(vals.reduce((s, x) => s + x * x, 0) / vals.length) : sd;

  const byRegime = {};
  const grouped = {};
  for (const r of baselineRows) {
    if (typeof r === 'object' && r && r.bucket && Number.isFinite(r.err)) {
      if (!grouped[r.bucket]) grouped[r.bucket] = [];
      grouped[r.bucket].push(r.err);
    }
  }
  for (const [b, arr] of Object.entries(grouped)) {
    if (arr.length >= minRegimeSamples) {
      const rMu = mean(arr);
      const rSd = Math.max(std(arr, rMu) ?? sd, scaleFloorKw);
      const rMed = median(arr);
      const rMad = Math.max(madSigma(arr, rMed) ?? rSd, scaleFloorKw);
      byRegime[b] = { samples: arr.length, meanKw: rMu, stdKw: rSd, medianKw: rMed, madSigmaKw: rMad };
    }
  }

  return {
    dcCapacityKw: cap,
    minScaleFrac,
    scaleFloorKw,
    samples: vals.length,
    meanKw: mu,
    stdKw: sd,
    rawStdKw: sdRaw,
    medianKw: med,
    madSigmaKw: madS,
    rmseKw: Math.max(rmse, scaleFloorKw),
    byRegime,
  };
}

/**
 * Normalize an ordered residual stream strictly causally using the chosen mode.
 * Returns objects `{ idx, tsMs, bucket, rawErr, normErr, scaleUsed, isMissing }`.
 * For `robust_rolling_mad`, rolling statistics at index `i` strictly use ONLY
 * valid observations from indices `< i` (never `i` or future!).
 */
export function normalizeResidualStream(
  rows,
  baseline,
  { mode = 'standardized_baseline', rollingWindow = 168, minRollingSamples = 24 } = {}
) {
  const cap = baseline.dcCapacityKw || 1;
  const floor = baseline.scaleFloorKw || 1e-6;
  const pastValid = [];
  const out = [];

  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    const err = typeof r === 'number' ? r : r?.err;
    const tsMs = typeof r === 'object' && r ? (r.tsMs ?? null) : null;
    const bucket = typeof r === 'object' && r ? (r.bucket ?? null) : null;
    const isMissing = !Number.isFinite(err);

    if (isMissing) {
      out.push({ idx: i, tsMs, bucket, rawErr: null, normErr: null, scaleUsed: null, isMissing: true });
      continue;
    }

    let normErr;
    let scaleUsed;

    if (mode === 'raw_kw') {
      scaleUsed = 1;
      normErr = err;
    } else if (mode === 'capacity_normalized') {
      scaleUsed = cap;
      normErr = (err - baseline.meanKw) / cap;
    } else if (mode === 'standardized_baseline') {
      scaleUsed = baseline.stdKw;
      normErr = (err - baseline.meanKw) / scaleUsed;
    } else if (mode === 'adaptive_regime_standardized') {
      const reg = bucket && baseline.byRegime[bucket] ? baseline.byRegime[bucket] : null;
      const mu = reg ? reg.meanKw : baseline.meanKw;
      scaleUsed = reg ? reg.stdKw : baseline.stdKw;
      normErr = (err - mu) / scaleUsed;
    } else if (mode === 'robust_rolling_mad') {
      // Strictly causal: pastValid holds ONLY indices < i!
      const win = pastValid.length >= minRollingSamples
        ? pastValid.slice(Math.max(0, pastValid.length - rollingWindow))
        : null;
      if (win) {
        // Anchor center to baseline median so sustained mean shift isn't absorbed before detection;
        // scale adapts robustly to rolling dispersion (floored by baseline MAD floor).
        const rMad = madSigma(win, median(win));
        scaleUsed = Math.max(rMad ?? baseline.madSigmaKw, floor, 0.25 * baseline.madSigmaKw);
        normErr = (err - baseline.medianKw) / scaleUsed;
      } else {
        scaleUsed = baseline.madSigmaKw;
        normErr = (err - baseline.medianKw) / scaleUsed;
      }
      pastValid.push(err);
    } else {
      throw new Error(`Unknown normalization mode: ${mode}`);
    }

    out.push({ idx: i, tsMs, bucket, rawErr: err, normErr, scaleUsed, isMissing: false });
  }

  return out;
}

/**
 * Strictly causal sudden-vs-gradual classifier using ONLY past values `<= i`!
 */
function classifyCausalDriftKind(pastNormValues, suddenWindow = 12, refSigma = 1.0) {
  if (pastNormValues.length < suddenWindow * 2) return { kind: 'gradual_drift', jumpRatio: 0 };
  const n = pastNormValues.length;
  const pre = pastNormValues.slice(Math.max(0, n - suddenWindow * 2), n - suddenWindow);
  const post = pastNormValues.slice(n - suddenWindow, n);
  const jump = Math.abs((mean(post) ?? 0) - (mean(pre) ?? 0));
  const ratio = jump / Math.max(refSigma, 1e-6);
  return {
    kind: ratio >= 1.0 ? 'sudden_shift' : 'gradual_drift',
    jumpRatio: round(ratio, 3),
  };
}

/**
 * Generic 4-state episode tracker: normal -> warning -> confirmed_drift -> recovering -> normal.
 * Guarantees NO duplicate alarms for the same unresolved drift event.
 */
function createEpisodeTracker({ recoveryWindow = 12, minConfirmedHold = 1 } = {}) {
  let state = 'normal';
  let active = null;
  let calmCount = 0;
  let warningStreak = 0;
  const episodes = [];
  const stateTrace = [];

  return {
    update({ idx, tsMs, stat, direction, warnActive, confActive, recoverOk, pastNorm, suddenWindow, refSigma }) {
      if (state === 'normal') {
        if (confActive) {
          const k = classifyCausalDriftKind(pastNorm, suddenWindow, refSigma);
          active = {
            episodeId: episodes.length + 1,
            warningIdx: idx,
            warningTsMs: tsMs,
            confirmedIdx: idx,
            confirmedTsMs: tsMs,
            recoveryIdx: null,
            recoveryTsMs: null,
            direction,
            kind: k.kind,
            jumpRatio: k.jumpRatio,
            peakStat: round(stat, 4),
            durationSamples: 1,
            status: 'confirmed_drift',
          };
          episodes.push(active);
          state = 'confirmed_drift';
          calmCount = 0;
          warningStreak = 0;
        } else if (warnActive) {
          state = 'warning';
          warningStreak = 1;
          active = {
            episodeId: episodes.length + 1,
            warningIdx: idx,
            warningTsMs: tsMs,
            confirmedIdx: null,
            confirmedTsMs: null,
            recoveryIdx: null,
            recoveryTsMs: null,
            direction,
            kind: null,
            jumpRatio: null,
            peakStat: round(stat, 4),
            durationSamples: 1,
            status: 'warning',
          };
          episodes.push(active);
        }
      } else if (state === 'warning') {
        active.durationSamples += 1;
        if (stat > active.peakStat) active.peakStat = round(stat, 4);
        if (confActive) {
          const k = classifyCausalDriftKind(pastNorm, suddenWindow, refSigma);
          active.confirmedIdx = idx;
          active.confirmedTsMs = tsMs;
          active.kind = k.kind;
          active.jumpRatio = k.jumpRatio;
          active.direction = direction;
          active.status = 'confirmed_drift';
          state = 'confirmed_drift';
          calmCount = 0;
        } else if (recoverOk) {
          calmCount += 1;
          if (calmCount >= Math.max(4, Math.floor(recoveryWindow / 2))) {
            active.recoveryIdx = idx;
            active.recoveryTsMs = tsMs;
            active.status = 'resolved_warning';
            active = null;
            state = 'normal';
            calmCount = 0;
          }
        } else {
          calmCount = 0;
          warningStreak += 1;
        }
      } else if (state === 'confirmed_drift' || state === 'recovering') {
        active.durationSamples += 1;
        if (stat > active.peakStat) active.peakStat = round(stat, 4);
        if (recoverOk && active.durationSamples >= minConfirmedHold) {
          state = 'recovering';
          calmCount += 1;
          if (calmCount >= recoveryWindow) {
            active.recoveryIdx = idx;
            active.recoveryTsMs = tsMs;
            active.status = 'recovered';
            active = null;
            state = 'normal';
            calmCount = 0;
          }
        } else {
          calmCount = 0;
          state = 'confirmed_drift';
        }
      }
      stateTrace.push({ idx, state, stat: round(stat, 4) });
    },
    finalize(lastStateTrace = true) {
      const confirmed = episodes.filter((e) => e.confirmedIdx !== null);
      const warningsOnly = episodes.filter((e) => e.confirmedIdx === null);
      const currentState = state;
      return {
        currentState,
        driftDetected: confirmed.length > 0,
        warningDetected: episodes.length > 0,
        confirmedEpisodeCount: confirmed.length,
        warningOnlyCount: warningsOnly.length,
        unresolvedCount: confirmed.filter((e) => e.recoveryIdx === null).length,
        firstConfirmedIdx: confirmed.length ? confirmed[0].confirmedIdx : null,
        firstWarningIdx: episodes.length ? episodes[0].warningIdx : null,
        episodes,
        ...(lastStateTrace ? { stateTrace } : {}),
      };
    },
  };
}

/**
 * 1. Scale-invariant two-sided Page-Hinkley detector (frozen baseline mean = 0
 *    in normalized space, causal classification, warning/confirmed/recovering states,
 *    no duplicate alarms for unresolved episodes).
 */
export function runNormalizedPageHinkley(
  normStream,
  {
    delta = 0.25,
    lambdaWarning = 6.0,
    lambdaConfirmed = 12.0,
    recoveryRatio = 0.4,
    recoveryWindow = 12,
    suddenWindow = 12,
    decayOnRecovery = 0.85,
    minSamples = 24,
    targetCenter = 0,
    refSigma = 1.0,
    includeTrace = false,
  } = {}
) {
  const tracker = createEpisodeTracker({ recoveryWindow });
  const pastNorm = [];
  let gPos = 0;
  let gNeg = 0;
  let missingCount = 0;
  let validCount = 0;
  let wasConfirmed = false;

  for (const item of normStream) {
    if (item.isMissing) {
      missingCount += 1;
      continue;
    }
    validCount += 1;
    const x = item.normErr - targetCenter;
    pastNorm.push(x);

    // Non-negative cumulative sum form (equivalent to PH `m - min_m` with frozen reference mean)
    // Includes gentle forgetting only while clearly recovering to allow episode closure.
    const posCand = gPos + x - delta;
    const negCand = gNeg - x - delta;
    gPos = Math.max(0, posCand);
    gNeg = Math.max(0, negCand);

    const maxStat = Math.max(gPos, gNeg);
    const dir = gPos >= gNeg ? 'positive_bias_shift' : 'negative_bias_shift';
    const ready = validCount >= minSamples;
    const confActive = ready && maxStat >= lambdaConfirmed;
    const warnActive = ready && maxStat >= lambdaWarning;
    // Recover when recent deviation stays near baseline (x within ±1.0σ) OR stat drops below recovery threshold
    const recentLow = pastNorm.length >= 4 && Math.abs(mean(pastNorm.slice(-4))) <= Math.max(delta * 2, 0.5 * refSigma);
    const recoverOk = maxStat <= lambdaWarning * recoveryRatio || recentLow;

    if (wasConfirmed && recentLow && maxStat > 0) {
      gPos *= decayOnRecovery;
      gNeg *= decayOnRecovery;
    }

    tracker.update({
      idx: item.idx,
      tsMs: item.tsMs,
      stat: maxStat,
      direction: dir,
      warnActive,
      confActive,
      recoverOk,
      pastNorm,
      suddenWindow,
      refSigma,
    });
    const st = tracker.finalize(false).currentState;
    if ((wasConfirmed && st === 'normal') || (st === 'normal' && maxStat > lambdaWarning * 0.8 && recentLow)) {
      gPos = 0;
      gNeg = 0;
    }
    wasConfirmed = st === 'confirmed_drift' || st === 'recovering';
  }

  return {
    detector: 'normalized_page_hinkley',
    params: { delta, lambdaWarning, lambdaConfirmed, recoveryRatio, recoveryWindow },
    validSamples: validCount,
    missingSamples: missingCount,
    ...tracker.finalize(includeTrace),
  };
}

/**
 * 2. Two-sided Tabular CUSUM (Page 1954) — standard SPC detector on normalized residuals.
 *    C+_t = max(0, C+_{t-1} + x_t - k), C-_t = max(0, C-_{t-1} - x_t - k).
 *    Default k=0.5σ (optimal for 1σ shift), h_warn=4.0σ, h_conf=6.0σ.
 */
export function runTabularCusum(
  normStream,
  {
    k = 0.5,
    hWarning = 4.0,
    hConfirmed = 6.0,
    recoveryWindow = 12,
    suddenWindow = 12,
    targetCenter = 0,
    refSigma = 1.0,
    includeTrace = false,
  } = {}
) {
  const tracker = createEpisodeTracker({ recoveryWindow });
  const pastNorm = [];
  let cPos = 0;
  let cNeg = 0;
  let validCount = 0;
  let missingCount = 0;
  let wasActive = false;

  for (const item of normStream) {
    if (item.isMissing) {
      missingCount += 1;
      continue;
    }
    validCount += 1;
    const x = item.normErr - targetCenter;
    pastNorm.push(x);

    cPos = Math.max(0, cPos + x - k);
    cNeg = Math.max(0, cNeg - x - k);
    const stat = Math.max(cPos, cNeg);
    const dir = cPos >= cNeg ? 'positive_bias_shift' : 'negative_bias_shift';
    const warnActive = stat >= hWarning;
    const confActive = stat >= hConfirmed;
    // Allow natural CUSUM return OR sustained calm local mean (prevents permanent latch after long shift)
    const calmLocal = pastNorm.length >= 4 && Math.abs(mean(pastNorm.slice(-4))) <= Math.max(k, 0.5 * refSigma);
    const recoverOk = stat <= hWarning * 0.5 || calmLocal;

    tracker.update({
      idx: item.idx,
      tsMs: item.tsMs,
      stat,
      direction: dir,
      warnActive,
      confActive,
      recoverOk,
      pastNorm,
      suddenWindow,
      refSigma,
    });
    const st = tracker.finalize(false).currentState;
    if (wasActive && st === 'normal') {
      cPos = 0;
      cNeg = 0;
    }
    wasActive = st !== 'normal';
  }

  return {
    detector: 'tabular_cusum',
    params: { k, hWarning, hConfirmed, recoveryWindow },
    validSamples: validCount,
    missingSamples: missingCount,
    ...tracker.finalize(includeTrace),
  };
}

/**
 * 3. Causal EWMA Control Chart (Roberts 1959) with exact finite-sample control limit.
 *    Great for gradual drift and natural automatic recovery without latch-up.
 */
export function runEwmaControlChart(
  normStream,
  {
    alpha = 0.05,
    lWarning = 2.5,
    lConfirmed = 3.0,
    recoveryWindow = 12,
    suddenWindow = 12,
    minSamples = 12,
    targetCenter = 0,
    refSigma = 1.0,
    includeTrace = false,
  } = {}
) {
  const tracker = createEpisodeTracker({ recoveryWindow });
  const pastNorm = [];
  let z = targetCenter;
  let validCount = 0;
  let missingCount = 0;

  for (const item of normStream) {
    if (item.isMissing) {
      missingCount += 1;
      continue;
    }
    validCount += 1;
    const x = item.normErr;
    pastNorm.push(x - targetCenter);

    z = alpha * x + (1 - alpha) * z;
    const sigmaZ = refSigma * Math.sqrt((alpha / (2 - alpha)) * (1 - (1 - alpha) ** (2 * validCount)));
    const zScore = Math.abs(z - targetCenter) / Math.max(sigmaZ, 1e-6);
    const dir = z >= targetCenter ? 'positive_bias_shift' : 'negative_bias_shift';
    const ready = validCount >= minSamples;

    tracker.update({
      idx: item.idx,
      tsMs: item.tsMs,
      stat: zScore,
      direction: dir,
      warnActive: ready && zScore >= lWarning,
      confActive: ready && zScore >= lConfirmed,
      recoverOk: zScore <= lWarning * 0.7,
      pastNorm,
      suddenWindow,
      refSigma,
    });
  }

  return {
    detector: 'ewma_control_chart',
    params: { alpha, lWarning, lConfirmed, recoveryWindow },
    validSamples: validCount,
    missingSamples: missingCount,
    ...tracker.finalize(includeTrace),
  };
}

/**
 * 4. Causal Rolling Scale-Ratio Detector (catches zero-mean variance / RMSE inflation
 *    that mean-shift detectors like Page-Hinkley, CUSUM, and EWMA miss!).
 */
export function runRollingScaleRatioDetector(
  normStream,
  {
    windowSize = 48,
    warnRatio = 1.4,
    confirmRatio = 1.75,
    recoverRatio = 1.25,
    recoveryWindow = 12,
    suddenWindow = 12,
    minSamples = 24,
    refSigma = 1.0,
    includeTrace = false,
  } = {}
) {
  const tracker = createEpisodeTracker({ recoveryWindow });
  const pastNorm = [];
  let validCount = 0;
  let missingCount = 0;

  for (const item of normStream) {
    if (item.isMissing) {
      missingCount += 1;
      continue;
    }
    validCount += 1;
    pastNorm.push(item.normErr);

    const win = pastNorm.slice(Math.max(0, pastNorm.length - windowSize));
    const rollingRms = Math.sqrt(win.reduce((s, v) => s + v * v, 0) / win.length);
    const ratio = rollingRms / Math.max(refSigma, 1e-6);
    const ready = validCount >= Math.max(minSamples, Math.floor(windowSize / 2));

    tracker.update({
      idx: item.idx,
      tsMs: item.tsMs,
      stat: ratio,
      direction: 'variance_inflation',
      warnActive: ready && ratio >= warnRatio,
      confActive: ready && ratio >= confirmRatio,
      recoverOk: ratio <= recoverRatio,
      pastNorm,
      suddenWindow,
      refSigma,
    });
  }

  return {
    detector: 'rolling_scale_ratio',
    params: { windowSize, warnRatio, confirmRatio, recoverRatio, recoveryWindow },
    validSamples: validCount,
    missingSamples: missingCount,
    ...tracker.finalize(includeTrace),
  };
}

/**
 * Full separated scale-invariant drift assessment:
 *  - `featureDistributionDrift`: strictly issuance-time covariate shift (PSI + TVD)
 *  - `predictionErrorDrift`: strictly past realized residuals (normalized + episode-deduplicated)
 */
export function evaluateScaleInvariantDrift({
  baselineRows,
  streamRows,
  dcCapacityKw,
  normalization = 'standardized_baseline',
  featureRefSeries = null,
  featureCurSeries = null,
  tempSplitC = 25.0,
  minScaleFrac = 0.005,
  rollingWindow = 168,
  recoveryWindow = 12,
  includeTrace = false,
}) {
  const baseline = fitResidualScaleBaseline(baselineRows, { dcCapacityKw, minScaleFrac });
  const normStream = normalizeResidualStream(streamRows, baseline, { mode: normalization, rollingWindow });

  // Scale reference inside normalized space (1.0 for standardized/MAD/regime; baseline.std/cap for capacity_normalized)
  const refSigma = normalization === 'capacity_normalized'
    ? Math.max(baseline.stdKw / baseline.dcCapacityKw, minScaleFrac)
    : normalization === 'raw_kw'
      ? Math.max(baseline.stdKw, 1)
      : 1.0;

  const ph = runNormalizedPageHinkley(normStream, {
    delta: 0.25 * refSigma,
    lambdaWarning: 6.0 * refSigma,
    lambdaConfirmed: 12.0 * refSigma,
    recoveryWindow,
    refSigma,
    includeTrace,
  });
  const cusum = runTabularCusum(normStream, {
    k: 0.5 * refSigma,
    hWarning: 4.0 * refSigma,
    hConfirmed: 6.0 * refSigma,
    recoveryWindow,
    refSigma,
    includeTrace,
  });
  const ewma = runEwmaControlChart(normStream, {
    alpha: 0.05,
    lWarning: 2.5,
    lConfirmed: 3.0,
    recoveryWindow,
    refSigma,
    includeTrace,
  });
  const scaleRatio = runRollingScaleRatioDetector(normStream, {
    windowSize: 48,
    warnRatio: 1.4,
    confirmRatio: 1.75,
    recoverRatio: 1.25,
    recoveryWindow,
    refSigma,
    includeTrace,
  });

  // Capacity-normalized summary statistics (strictly scale-invariant!)
  const validCur = normStream.filter((r) => !r.isMissing).map((r) => r.rawErr);
  const curMeanKw = validCur.length ? mean(validCur) : null;
  const curRmseKw = validCur.length ? Math.sqrt(validCur.reduce((s, x) => s + x * x, 0) / validCur.length) : null;

  // Capacity-normalized temperature-stratified specific yield ((kW / P_dc) / (POA / 1000))
  const normYield = (rows, pred) => {
    const sub = rows.filter((r) => typeof r === 'object' && r && pred(r) && Number.isFinite(r.poaWm2) && r.poaWm2 >= 300 && Number.isFinite(r.powerKw));
    return sub.length >= 10
      ? round(mean(sub.map((r) => (r.powerKw / baseline.dcCapacityKw) / (r.poaWm2 / 1000))), 4)
      : null;
  };
  const coolRef = normYield(baselineRows, (r) => Number.isFinite(r.tempC) && r.tempC <= tempSplitC);
  const coolCur = normYield(streamRows, (r) => Number.isFinite(r.tempC) && r.tempC <= tempSplitC);
  const warmRef = normYield(baselineRows, (r) => Number.isFinite(r.tempC) && r.tempC > tempSplitC);
  const warmCur = normYield(streamRows, (r) => Number.isFinite(r.tempC) && r.tempC > tempSplitC);

  const detectors = { normalized_page_hinkley: ph, tabular_cusum: cusum, ewma_control_chart: ewma, rolling_scale_ratio: scaleRatio };
  const confirmedDetectors = Object.entries(detectors).filter(([, d]) => d.driftDetected).map(([k]) => k);
  const warningDetectors = Object.entries(detectors).filter(([, d]) => d.warningDetected).map(([k]) => k);
  const overallStatus = confirmedDetectors.length > 0
    ? 'confirmed_drift'
    : warningDetectors.length > 0
      ? 'warning'
      : 'normal';

  const featureDistributionDrift = featureRefSeries && featureCurSeries
    ? computeIssuanceInputShift({ refSeries: featureRefSeries, curSeries: featureCurSeries })
    : { labelSpace: 'causal_issuance_inputs_only', available: false };

  return {
    scaleInvarianceMetadata: {
      normalization,
      dcCapacityKw: baseline.dcCapacityKw,
      minScaleFrac,
      refMeanPctDc: round((baseline.meanKw / baseline.dcCapacityKw) * 100, 3),
      refStdPctDc: round((baseline.stdKw / baseline.dcCapacityKw) * 100, 3),
      refMadSigmaPctDc: round((baseline.madSigmaKw / baseline.dcCapacityKw) * 100, 3),
      refRmsePctDc: round((baseline.rmseKw / baseline.dcCapacityKw) * 100, 3),
      refScaleNormalized: round(refSigma, 6),
    },
    featureDistributionDrift,
    predictionErrorDrift: {
      labelSpace: 'causal_past_residuals_only',
      status: overallStatus,
      confirmedBy: confirmedDetectors,
      warningBy: warningDetectors,
      validSamples: validCur.length,
      missingSamples: streamRows.length - validCur.length,
      biasPctDc: curMeanKw !== null ? round((curMeanKw / baseline.dcCapacityKw) * 100, 3) : null,
      biasShiftPctDc: curMeanKw !== null ? round(((curMeanKw - baseline.meanKw) / baseline.dcCapacityKw) * 100, 3) : null,
      rmsePctDc: curRmseKw !== null ? round((curRmseKw / baseline.dcCapacityKw) * 100, 3) : null,
      rmseRatio: curRmseKw !== null ? round(curRmseKw / baseline.rmseKw, 3) : null,
      normalizedSpecificYield: {
        tempSplitC,
        coolRef,
        coolCur,
        warmRef,
        warmCur,
        warmYieldDropPct: warmRef && warmCur ? round(((warmCur - warmRef) / warmRef) * 100, 2) : null,
      },
      detectors,
    },
  };
}

/**
 * Evaluate synthetic or labelled drift-detector performance honestly:
 *  - falseAlarmRatePct: confirmed episodes occurring strictly before `driftStartIdx`
 *  - detected: whether at least 1 confirmed episode starts at or after `driftStartIdx`
 *  - detectionDelaySamples: first confirmed index >= driftStartIdx minus driftStartIdx
 */
export function scoreDetectorPerformance(detectorResult, driftStartIdx = null) {
  const confirmed = (detectorResult.episodes || []).filter((e) => e.confirmedIdx !== null);
  if (driftStartIdx === null) {
    return {
      totalConfirmedEpisodes: confirmed.length,
      falsePositiveEpisodes: confirmed.length,
      falsePositiveRatePct: round((confirmed.length / Math.max(1, detectorResult.validSamples)) * 100, 3),
      detected: null,
      detectionDelaySamples: null,
    };
  }
  const pre = confirmed.filter((e) => e.confirmedIdx < driftStartIdx);
  const post = confirmed.filter((e) => e.confirmedIdx >= driftStartIdx);
  return {
    totalConfirmedEpisodes: confirmed.length,
    falsePositiveEpisodes: pre.length,
    postDriftEpisodes: post.length,
    detected: post.length > 0,
    detectionDelaySamples: post.length > 0 ? post[0].confirmedIdx - driftStartIdx : null,
    firstPostDriftKind: post.length > 0 ? post[0].kind : null,
  };
}
