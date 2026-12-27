/**
 * Pure, zero-dependency Adaptive Forecast Reliability & Conformal Calibration
 * module for GridLens Phase 6D Stage 2E.
 *
 * Strict causality guarantee:
 *  - Every online / rolling calibration method accepts `revealLagHours` (default 24h
 *    for day-ahead operational forecasts) so ONLY residuals from timestamps
 *    `tau <= t - revealLagHours` ever update the interval at timestamp `t`.
 *  - Never claims target coverage merely because it targets `coverageTarget`:
 *    `evaluateCalibrationReliability()` always emits an honest empirical label.
 */

import { clamp, round } from './physics.js';

function quantile(arr, q) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[clamp(Math.floor(s.length * q), 0, s.length - 1)];
}

/**
 * Evaluate interval reliability honestly across overall, daylight, per-regime,
 * and per-month slices using PICP, mean width, and Winkler score (proper rule).
 */
export function evaluateCalibrationReliability({
  records, // [{ tsMs, bucket, pred, y, lo, hi }]
  coverageTarget = 0.90,
}) {
  const alpha = 1 - coverageTarget;
  const scoreSlice = (rows) => {
    const n = rows.length;
    if (!n) return { samples: 0, picp: null, meanWidthKw: null, winklerScoreKw: null, coverageGap: null };
    let covered = 0, wSum = 0, winkSum = 0;
    for (const r of rows) {
      const w = Math.max(0, r.hi - r.lo);
      wSum += w;
      if (r.y >= r.lo && r.y <= r.hi) {
        covered += 1;
        winkSum += w;
      } else if (r.y < r.lo) {
        winkSum += w + (2 / alpha) * (r.lo - r.y);
      } else {
        winkSum += w + (2 / alpha) * (r.y - r.hi);
      }
    }
    const picp = covered / n;
    return {
      samples: n,
      picp: round(picp, 4),
      meanWidthKw: round(wSum / n, 2),
      winklerScoreKw: round(winkSum / n, 2),
      coverageGap: round(picp - coverageTarget, 4),
    };
  };

  const overall = scoreSlice(records);
  const daylight = scoreSlice(records.filter((r) => r.bucket !== 'night'));
  const byRegime = {};
  const byMonth = {};
  for (const r of records) {
    if (!byRegime[r.bucket]) byRegime[r.bucket] = [];
    byRegime[r.bucket].push(r);
    const ym = new Date(r.tsMs).toISOString().slice(0, 7);
    if (!byMonth[ym]) byMonth[ym] = [];
    byMonth[ym].push(r);
  }

  const meetsTargetDaylight = daylight.picp !== null && Math.abs(daylight.picp - coverageTarget) <= 0.03;
  const honestLabel = daylight.picp === null
    ? 'insufficient_daylight_data'
    : daylight.picp < coverageTarget - 0.03
      ? `UNDERCOVERED_daylight_${Math.round(daylight.picp * 1000) / 10}pct_vs_${Math.round(coverageTarget * 100)}pct`
      : daylight.picp > coverageTarget + 0.03
        ? `OVERCOVERED_daylight_${Math.round(daylight.picp * 1000) / 10}pct_vs_${Math.round(coverageTarget * 100)}pct`
        : 'CALIBRATED_within_3pp_daylight';

  return {
    nominalTarget: coverageTarget,
    meetsTargetWithin3ppDaylight: meetsTargetDaylight,
    honestCoverageLabel: honestLabel,
    overall,
    daylight,
    byRegime: Object.fromEntries(Object.entries(byRegime).map(([k, v]) => [k, scoreSlice(v)])),
    byMonth: Object.fromEntries(Object.entries(byMonth).sort().map(([k, v]) => [k, scoreSlice(v)])),
  };
}

/**
 * 1. Static split-conformal baseline (Stage 2D comparison anchor).
 */
export function runStaticConformal({
  valDaylightAbsErrs,
  testStream, // ordered [{ tsMs, bucket, pred, y }]
  coverageTarget = 0.90,
  minBound = 0,
  maxBound = 982.3,
}) {
  const radius = valDaylightAbsErrs.length ? quantile(valDaylightAbsErrs, coverageTarget) : 0;
  const recs = testStream.map((r) => {
    const rad = r.bucket === 'night' ? 0 : radius;
    return { ...r, lo: clamp(r.pred - rad, minBound, maxBound), hi: clamp(r.pred + rad, minBound, maxBound), radiusKw: round(rad, 3) };
  });
  return {
    method: 'static_split_conformal',
    initialRadiusKw: round(radius, 3),
    metrics: evaluateCalibrationReliability({ records: recs, coverageTarget }),
  };
}

/**
 * 2. Causal rolling-window residual conformal prediction (global or regime-conditional).
 * Only residuals from `idx <= t - revealLagSteps` are visible when sizing interval at `t`!
 */
export function runRollingConformal({
  historyStream, // validation stream immediately preceding testStream (ordered)
  testStream,    // ordered [{ tsMs, bucket, pred, y }]
  windowHours = 336,
  revealLagSteps = 24,
  coverageTarget = 0.90,
  minSamples = 40,
  minRegimeSamples = 30,
  regimeConditional = false,
  minBound = 0,
  maxBound = 982.3,
}) {
  const combined = [...historyStream, ...testStream];
  const fallbackErrs = historyStream.filter((r) => r.bucket !== 'night').map((r) => Math.abs(r.y - r.pred));
  const fallbackRadius = fallbackErrs.length ? quantile(fallbackErrs, coverageTarget) : 0;

  const startIdx = historyStream.length;
  const recs = [];
  let regimeFallbackCount = 0;
  let globalFallbackCount = 0;

  for (let i = startIdx; i < combined.length; i += 1) {
    const cur = combined[i];
    if (cur.bucket === 'night') {
      recs.push({ ...cur, lo: 0, hi: 0, radiusKw: 0 });
      continue;
    }

    const endExcl = Math.max(0, i - revealLagSteps + 1);
    const beg = Math.max(0, endExcl - windowHours);
    const globalErrs = [];
    const regErrs = [];
    for (let j = beg; j < endExcl; j += 1) {
      const h = combined[j];
      if (h.bucket === 'night') continue;
      const ae = Math.abs(h.y - h.pred);
      globalErrs.push(ae);
      if (regimeConditional && h.bucket === cur.bucket) regErrs.push(ae);
    }

    let rad;
    if (regimeConditional && regErrs.length >= minRegimeSamples) {
      rad = quantile(regErrs, coverageTarget);
    } else if (globalErrs.length >= minSamples) {
      if (regimeConditional) regimeFallbackCount += 1;
      rad = quantile(globalErrs, coverageTarget);
    } else {
      globalFallbackCount += 1;
      rad = fallbackRadius;
    }

    recs.push({ ...cur, lo: clamp(cur.pred - rad, minBound, maxBound), hi: clamp(cur.pred + rad, minBound, maxBound), radiusKw: round(rad, 3) });
  }

  return {
    method: regimeConditional ? `rolling_regime_conformal_${windowHours}h` : `rolling_global_conformal_${windowHours}h`,
    windowHours,
    revealLagSteps,
    regimeConditional,
    regimeFallbackCount,
    globalFallbackCount,
    metrics: evaluateCalibrationReliability({ records: recs, coverageTarget }),
  };
}

/**
 * 3. Adaptive Conformal Inference (ACI — Gibbs & Candès 2021) with causal reveal lag.
 * Maintains online miscoverage level `alpha_t` on daylight hours:
 *   alpha_{t+1} = clamp(alpha_t + gamma * (alpha_target - err_{t - lag}), 0.005, 0.50)
 * Computes quantile `(1 - alpha_t)` over a causal rolling window of revealed daylight residuals.
 */
export function runAdaptiveConformalInference({
  historyStream,
  testStream,
  windowHours = 336,
  revealLagSteps = 24,
  coverageTarget = 0.90,
  gamma = 0.02,
  minSamples = 40,
  minBound = 0,
  maxBound = 982.3,
}) {
  const alphaTarget = 1 - coverageTarget;
  const combined = [...historyStream, ...testStream];
  const fallbackErrs = historyStream.filter((r) => r.bucket !== 'night').map((r) => Math.abs(r.y - r.pred));
  const fallbackRadius = fallbackErrs.length ? quantile(fallbackErrs, coverageTarget) : 0;

  let alphaT = alphaTarget;
  const emitted = new Array(combined.length).fill(null);
  let lastRevealed = -1;
  const startIdx = historyStream.length;
  const recs = [];
  const alphaTrace = [];

  for (let i = startIdx; i < combined.length; i += 1) {
    // Update alpha_t strictly from newly revealed causal daylight errors (j <= i - revealLagSteps)
    const revealUpTo = i - revealLagSteps;
    while (lastRevealed < revealUpTo) {
      lastRevealed += 1;
      const e = emitted[lastRevealed];
      if (e && e.bucket !== 'night') {
        const miss = (e.y < e.lo || e.y > e.hi) ? 1 : 0;
        alphaT = clamp(alphaT + gamma * (alphaTarget - miss), 0.005, 0.50);
      }
    }

    const cur = combined[i];
    if (cur.bucket === 'night') {
      emitted[i] = { ...cur, lo: 0, hi: 0 };
      recs.push({ ...cur, lo: 0, hi: 0, radiusKw: 0, alphaT: round(alphaT, 4) });
      continue;
    }

    const endExcl = Math.max(0, i - revealLagSteps + 1);
    const beg = Math.max(0, endExcl - windowHours);
    const errs = [];
    for (let j = beg; j < endExcl; j += 1) {
      if (combined[j].bucket !== 'night') errs.push(Math.abs(combined[j].y - combined[j].pred));
    }

    const qLevel = clamp(1 - alphaT, 0.50, 0.995);
    const rad = errs.length >= minSamples ? quantile(errs, qLevel) : fallbackRadius;
    const lo = clamp(cur.pred - rad, minBound, maxBound);
    const hi = clamp(cur.pred + rad, minBound, maxBound);
    emitted[i] = { ...cur, lo, hi };
    alphaTrace.push(alphaT);
    recs.push({ ...cur, lo, hi, radiusKw: round(rad, 3), alphaT: round(alphaT, 4) });
  }

  return {
    method: `aci_gibbs_candes_${windowHours}h_g${gamma}`,
    windowHours,
    revealLagSteps,
    gamma,
    finalAlphaT: round(alphaT, 4),
    meanAlphaT: alphaTrace.length ? round(alphaTrace.reduce((s, x) => s + x, 0) / alphaTrace.length, 4) : alphaTarget,
    metrics: evaluateCalibrationReliability({ records: recs, coverageTarget }),
  };
}
