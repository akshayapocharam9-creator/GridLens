/**
 * Pure, zero-dependency Causal Local-Hour & Season-Aware Solar Forecast Calibration
 * for GridLens Phase 7C.
 *
 * Root cause discovered across 4,975 out-of-sample hours of PVDAQ 9068 (2024-09 -> 2025-04):
 *  - Autumn h16-h17: NWP Ridge UNDER-predicts by -204 to -223 kW.
 *  - Winter h16-h17: The EXACT same model flips sign and OVER-predicts by +245 kW (h16)
 *    and +96 kW (h17), causing +44.96 kW peak-hour bias (pkSkill = -3.178 vs naive).
 *  - Spring h16-h18: Flips back to UNDER-prediction (-130 to -186 kW).
 *
 * A 14-day global elevation-bin bias (Phase 7) smeared Autumn under-prediction into
 * Winter over-prediction. Here we implement strictly causal, prefix-invariant calibrators:
 *  1. `buildCausalLocalHourEwmaCorrectedSeries`: fast per-local-hour EWMA residual
 *     bias tracker (`j <= t - revealLagSteps`) that adapts within 3-5 days across
 *     seasonal azimuth/backtracking/snow transitions without future leakage.
 *  2. `buildCausalSeasonLocalHourHybridSeries`: combines per-local-hour EWMA de-biasing
 *     with a causal error-skill gate that shrinks toward `seasonal_naive_24h` on hours
 *     where recent revealed NWP squared error exceeds naive squared error!
 *
 * Strict physical invariants:
 *  - Every prediction uses ONLY observations strictly revealed at `j <= t - revealLagSteps`.
 *  - Exact prefix invariance: perturbing future `actualKw[j]` (`j > t - revealLagSteps`)
 *    changes `out[t]` by strictly 0.
 *  - Astronomical physical envelope clamp respects single-axis tracker vs fixed-tilt geometry.
 */

import { clamp } from './physics.js';
import { computePhysicalPvUpperBoundKw } from './dispatchSafety.js';

export function getLocalHour(tsMs, utcOffsetH = -7) {
  const h = new Date(tsMs).getUTCHours() + utcOffsetH;
  return ((Math.round(h) % 24) + 24) % 24;
}

export function getSeasonLabel(tsMs) {
  const m = new Date(tsMs).getUTCMonth() + 1;
  if (m === 12 || m === 1 || m === 2) return 'winter';
  if (m >= 3 && m <= 5) return 'spring';
  if (m >= 6 && m <= 8) return 'summer';
  return 'autumn';
}

/**
 * Strictly causal per-local-hour EWMA residual bias correction.
 *
 * At step `t`, processes only newly revealed indices `j <= t - revealLagSteps`
 * (using the exact same local-hour bucket `0..23`), updating:
 *   bias[h] = (1 - alpha) * bias[h] + alpha * (predKw[j] - actualKw[j])
 *
 * Optionally bounds adjustment by `maxCorrectionFrac * upperBoundKw` to stay
 * numerically stable across sparse or sensor-glitch periods.
 */
export function buildCausalLocalHourEwmaCorrectedSeries({
  tsMs,
  predKw,
  actualKw, // READ STRICTLY at index j <= t - revealLagSteps (prefix-invariant!)
  elevDeg,
  dcKw,
  acKw,
  mount = 'single_axis_tracker',
  utcOffsetH = -7,
  revealLagSteps = 24,
  alpha = 0.25,
  minHourSamples = 2,
  damping = 0.9,
  maxCorrectionFrac = 0.75,
  nightElevCutoffDeg = -0.5,
}) {
  const n = predKw.length;
  const out = new Array(n);
  const bias = new Array(24).fill(0);
  const count = new Array(24).fill(0);
  const hours = tsMs.map((ms) => getLocalHour(ms, utcOffsetH));
  const effAlpha = clamp(alpha, 0.01, 0.9);
  const effDamp = clamp(damping, 0, 1);
  const maxCap = Math.min(acKw, dcKw);

  let lastRevealed = -1;
  for (let t = 0; t < n; t += 1) {
    // 1. Reveal strictly past observations up to t - revealLagSteps
    const revTo = t - revealLagSteps;
    while (lastRevealed < revTo) {
      lastRevealed += 1;
      const pj = predKw[lastRevealed];
      const aj = actualKw[lastRevealed];
      const ej = elevDeg[lastRevealed];
      if (Number.isFinite(pj) && Number.isFinite(aj) && Number.isFinite(ej) && ej > nightElevCutoffDeg) {
        const hj = hours[lastRevealed];
        const err = pj - aj;
        if (count[hj] === 0) bias[hj] = err;
        else bias[hj] = (1 - effAlpha) * bias[hj] + effAlpha * err;
        count[hj] += 1;
      }
    }

    // 2. Apply causal correction at timestamp t
    const e = elevDeg[t];
    if (!Number.isFinite(e) || e <= nightElevCutoffDeg) {
      out[t] = 0;
      continue;
    }
    const h = hours[t];
    const upper = e <= 0
      ? maxCap * 0.02 // tiny twilight sensor margin only when actually observed
      : computePhysicalPvUpperBoundKw(e, { dcKw, acKw, mount, nightElevCutoffDeg });
    const rawPred = Number.isFinite(predKw[t]) ? predKw[t] : 0;
    const rawAdj = count[h] >= minHourSamples ? bias[h] * effDamp : 0;
    const maxShift = Math.max(upper, rawPred) * clamp(maxCorrectionFrac, 0.1, 1.0);
    const boundedAdj = clamp(rawAdj, -maxShift, maxShift);
    out[t] = clamp(rawPred - boundedAdj, 0, Math.min(upper > 0 ? upper : maxCap, maxCap));
  }
  return out;
}

/**
 * Strictly causal Local-Hour EWMA Bias Correction + Error-Skill Gated Shrinkage toward Naive.
 *
 * Tracks BOTH:
 *   - Per-local-hour EWMA residual bias `(debiased_pred - actual)`
 *   - Per-local-hour EWMA squared error of debiased NWP vs `seasonal_naive_24h`
 *
 * When recent revealed NWP error at local hour `h` beats naive, trusts debiased NWP;
 * when NWP degrades at local hour `h` (e.g., winter dusk terrain/snow shift), smoothly
 * shrinks weight toward `seasonal_naive_24h` — strictly causally and automatically!
 */
export function buildCausalSeasonLocalHourHybridSeries({
  tsMs,
  predKw,
  naiveKw,
  actualKw, // READ STRICTLY at index j <= t - revealLagSteps
  elevDeg,
  dcKw,
  acKw,
  mount = 'single_axis_tracker',
  utcOffsetH = -7,
  revealLagSteps = 24,
  alphaBias = 0.28,
  alphaSkill = 0.20,
  minHourSamples = 3,
  damping = 0.9,
  nightElevCutoffDeg = -0.5,
  skillSharpness = 1.0,
}) {
  const n = predKw.length;
  const out = new Array(n);
  const bias = new Array(24).fill(0);
  const msePred = new Array(24).fill(0);
  const mseNaive = new Array(24).fill(0);
  const count = new Array(24).fill(0);
  const hours = tsMs.map((ms) => getLocalHour(ms, utcOffsetH));
  const aB = clamp(alphaBias, 0.01, 0.9);
  const aS = clamp(alphaSkill, 0.01, 0.9);
  const effDamp = clamp(damping, 0, 1);
  const maxCap = Math.min(acKw, dcKw);

  // Store causal debiased predictions emitted at step i so skill update sees true ex-ante error
  const emittedDebiased = new Array(n).fill(0);

  let lastRevealed = -1;
  for (let t = 0; t < n; t += 1) {
    const revTo = t - revealLagSteps;
    while (lastRevealed < revTo) {
      lastRevealed += 1;
      const pj = predKw[lastRevealed];
      const dj = emittedDebiased[lastRevealed];
      const nj = naiveKw[lastRevealed];
      const aj = actualKw[lastRevealed];
      const ej = elevDeg[lastRevealed];
      if (Number.isFinite(pj) && Number.isFinite(aj) && Number.isFinite(nj) && Number.isFinite(ej) && ej > nightElevCutoffDeg) {
        const hj = hours[lastRevealed];
        const rawErr = pj - aj;
        const debSq = (dj - aj) ** 2;
        const nvSq = (nj - aj) ** 2;
        if (count[hj] === 0) {
          bias[hj] = rawErr;
          msePred[hj] = debSq;
          mseNaive[hj] = nvSq;
        } else {
          bias[hj] = (1 - aB) * bias[hj] + aB * rawErr;
          msePred[hj] = (1 - aS) * msePred[hj] + aS * debSq;
          mseNaive[hj] = (1 - aS) * mseNaive[hj] + aS * nvSq;
        }
        count[hj] += 1;
      }
    }

    const e = elevDeg[t];
    if (!Number.isFinite(e) || e <= nightElevCutoffDeg) {
      emittedDebiased[t] = 0;
      out[t] = 0;
      continue;
    }

    const h = hours[t];
    const upper = e <= 0
      ? maxCap * 0.02
      : computePhysicalPvUpperBoundKw(e, { dcKw, acKw, mount, nightElevCutoffDeg });
    const ceil = Math.min(upper > 0 ? upper : maxCap, maxCap);
    const rawPred = Number.isFinite(predKw[t]) ? predKw[t] : 0;
    const rawAdj = count[h] >= minHourSamples ? bias[h] * effDamp : 0;
    const debiased = clamp(rawPred - rawAdj, 0, ceil);
    emittedDebiased[t] = debiased;

    let wNwp = 1.0;
    if (count[h] >= minHourSamples) {
      // Smooth causal skill gate: w = nvMse / (nvMse + predMse^p), anchored around 0.5 at parity
      const nv = Math.max(mseNaive[h], 1e-3);
      const pr = Math.max(msePred[h], 1e-3);
      // Convert skill ratio to [0, 1] weight favoring better recent performer at local hour h
      const skill = 1 - Math.sqrt(pr) / Math.sqrt(nv); // >0 => debiased NWP beats naive
      wNwp = clamp(0.5 + skillSharpness * skill * 1.5, 0, 1);
    }

    const nvVal = clamp(Number.isFinite(naiveKw[t]) ? naiveKw[t] : 0, 0, ceil);
    out[t] = clamp(wNwp * debiased + (1 - wNwp) * nvVal, 0, ceil);
  }

  return out;
}
