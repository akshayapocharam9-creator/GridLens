/**
 * Pure, zero-dependency statistical helpers for Phase 6D Stage 2C-r1
 * complete statistical correction.
 *
 * Guarantees:
 *  - Identical configurable `zeroTolerance` deadband across Wilcoxon & Sign Test.
 *  - Exact mid-ranks and tie variance correction Σ(t³ - t) / 48 for Wilcoxon.
 *  - Handles all-zero / insufficient-sample vectors cleanly (returns p=1 / null).
 *  - Exact two-sided binomial Sign Test in log-factorial space.
 *  - Exact Holm-Bonferroni step-down FWER correction.
 *  - Deterministic seeded moving-block bootstrap (both non-circular and circular).
 */

const round2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
const round4 = (x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null);
const round6 = (x) => (Number.isFinite(x) ? Math.round(x * 1_000_000) / 1_000_000 : null);

export function erf(x) {
  // Abramowitz & Stegun 7.1.26 (max abs error 1.5e-7)
  const sign = x >= 0 ? 1 : -1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}

export const normalCdf = (z) => 0.5 * (1 + erf(z / Math.SQRT2));

export function quantileSorted(sorted, q) {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/**
 * Paired Wilcoxon signed-rank test (two-sided normal approximation with tie correction).
 * Drops zero differences strictly within `|d| <= zeroTolerance` (consistent with Sign Test).
 * Ties in absolute magnitude are grouped when `|ad_j - ad_i| <= tieTolerance`.
 */
export function wilcoxonSignedRank(deltas, { zeroTolerance = 1e-4, tieTolerance = 1e-9 } = {}) {
  const zeroCount = deltas.filter((d) => Math.abs(d) <= zeroTolerance).length;
  const nz = deltas.filter((d) => Math.abs(d) > zeroTolerance);
  const n = nz.length;

  if (n === 0) {
    return {
      zeroTolerance,
      totalPairs: deltas.length,
      zeroCount,
      n: 0,
      wPlus: 0,
      wMinus: 0,
      wStat: 0,
      z: null,
      pValueTwoSided: 1,
      note: 'all_zero_within_tolerance',
    };
  }

  const absPairs = nz.map((d) => ({ d, ad: Math.abs(d) })).sort((a, b) => a.ad - b.ad);
  let tieCorrection = 0;
  let wPlus = 0;
  let wMinus = 0;
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && Math.abs(absPairs[j + 1].ad - absPairs[i].ad) <= tieTolerance) j += 1;
    const avgRank = (i + 1 + j + 1) / 2;
    const t = j - i + 1;
    if (t > 1) tieCorrection += (t ** 3 - t) / 48;
    for (let k = i; k <= j; k += 1) {
      if (absPairs[k].d > 0) wPlus += avgRank;
      else wMinus += avgRank;
    }
    i = j + 1;
  }

  const wStat = Math.min(wPlus, wMinus);
  if (n < 6) {
    return {
      zeroTolerance,
      totalPairs: deltas.length,
      zeroCount,
      n,
      wPlus: round4(wPlus),
      wMinus: round4(wMinus),
      wStat: round4(wStat),
      z: null,
      pValueTwoSided: null,
      note: 'too_few_nonzero_pairs_for_normal_approx',
    };
  }

  const meanW = (n * (n + 1)) / 4;
  const varW = (n * (n + 1) * (2 * n + 1)) / 24 - tieCorrection;
  if (varW <= 0) {
    return {
      zeroTolerance,
      totalPairs: deltas.length,
      zeroCount,
      n,
      wPlus: round4(wPlus),
      wMinus: round4(wMinus),
      wStat: round4(wStat),
      z: 0,
      pValueTwoSided: 1,
      note: 'degenerate_zero_variance',
    };
  }
  const z = (wPlus - meanW) / Math.sqrt(varW);
  const p = 2 * (1 - normalCdf(Math.abs(z)));
  return {
    zeroTolerance,
    totalPairs: deltas.length,
    zeroCount,
    n,
    wPlus: round4(wPlus),
    wMinus: round4(wMinus),
    wStat: round4(wStat),
    z: round4(z),
    pValueTwoSided: round6(p),
  };
}

/**
 * Exact two-sided binomial Sign Test with identical `zeroTolerance` deadband.
 */
export function signTest(deltas, { zeroTolerance = 1e-4 } = {}) {
  const wins = deltas.filter((d) => d > zeroTolerance).length;
  const losses = deltas.filter((d) => d < -zeroTolerance).length;
  const zeroCount = deltas.length - wins - losses;
  const n = wins + losses;
  if (n === 0) {
    return { zeroTolerance, totalPairs: deltas.length, zeroCount, wins: 0, losses: 0, n: 0, pValueTwoSided: 1 };
  }
  const k = Math.min(wins, losses);
  const logFact = new Array(n + 1).fill(0);
  for (let i = 1; i <= n; i += 1) logFact[i] = logFact[i - 1] + Math.log(i);
  let tail = 0;
  for (let i = 0; i <= k; i += 1) {
    tail += Math.exp(logFact[n] - logFact[i] - logFact[n - i] - n * Math.LN2);
  }
  return {
    zeroTolerance,
    totalPairs: deltas.length,
    zeroCount,
    wins,
    losses,
    n,
    pValueTwoSided: round6(Math.min(1, 2 * tail)),
  };
}

/**
 * Exact Holm-Bonferroni step-down FWER adjustment.
 * Items with `rawP === null` (e.g. `n < 6` normal approx omitted) are excluded from rank ordering
 * and marked `adjustedP: null, excludedNullP: true` — OR callers pass exact sign-test p-values.
 */
export function holmBonferroni(items, alpha = 0.05) {
  const valid = [];
  const excluded = [];
  items.forEach((it, idx) => {
    if (it.rawP === null || it.rawP === undefined || !Number.isFinite(it.rawP)) {
      excluded.push({ ...it, idx, holmRank: null, holmMultiplier: null, adjustedP: null, rejectAtAlpha05: false, excludedNullP: true });
    } else {
      valid.push({ ...it, idx });
    }
  });
  valid.sort((a, b) => a.rawP - b.rawP);
  const m = valid.length;
  let runningMax = 0;
  for (let rank = 0; rank < m; rank += 1) {
    const mult = m - rank;
    runningMax = Math.max(runningMax, valid[rank].rawP * mult);
    valid[rank].holmRank = rank + 1;
    valid[rank].holmMultiplier = mult;
    valid[rank].adjustedP = round6(Math.min(1, runningMax));
    valid[rank].rejectAtAlpha05 = valid[rank].adjustedP < alpha;
    valid[rank].excludedNullP = false;
  }
  return [...valid, ...excluded]
    .sort((a, b) => a.idx - b.idx)
    .map(({ idx, ...rest }) => rest);
}

/**
 * Deterministic seeded moving-block bootstrap for total net-value difference.
 * Supports both non-circular (`start in [0, n - L]`) and circular (`(start + j) % n`).
 */
export function movingBlockBootstrap(
  dailyDeltas,
  { blockSize = 3, circular = false, resamples = 10000, seed = 20261227 } = {}
) {
  const n = dailyDeltas.length;
  if (n === 0 || blockSize < 1 || blockSize > n) {
    throw new RangeError(`Invalid bootstrap params: n=${n}, blockSize=${blockSize}`);
  }
  let state = seed >>> 0;
  const rand = () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };

  const maxStart = circular ? n - 1 : n - blockSize;
  const totals = new Array(resamples);
  for (let b = 0; b < resamples; b += 1) {
    let sum = 0;
    let filled = 0;
    while (filled < n) {
      const st = Math.floor(rand() * (maxStart + 1));
      const take = Math.min(blockSize, n - filled);
      for (let j = 0; j < take; j += 1) {
        sum += circular ? dailyDeltas[(st + j) % n] : dailyDeltas[st + j];
      }
      filled += take;
    }
    totals[b] = sum;
  }
  totals.sort((a, b) => a - b);
  return {
    circular,
    blockSizeDays: blockSize,
    resamples,
    seed,
    possibleStartCount: maxStart + 1,
    finalBlockTruncatedDays: n % blockSize === 0 ? 0 : n % blockSize,
    ci95LowUsd: round2(quantileSorted(totals, 0.025)),
    ci95HighUsd: round2(quantileSorted(totals, 0.975)),
    probPositive: round4(totals.filter((x) => x > 0).length / resamples),
  };
}

/**
 * Lag-1 sample autocorrelation of paired daily deltas (diagnostic for temporal dependence).
 */
export function lag1Autocorrelation(arr) {
  const n = arr.length;
  if (n < 3) return null;
  const mean = arr.reduce((s, x) => s + x, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i += 1) {
    const d = arr[i] - mean;
    den += d * d;
    if (i > 0) num += d * (arr[i - 1] - mean);
  }
  return den <= 1e-12 ? 0 : round4(num / den);
}
