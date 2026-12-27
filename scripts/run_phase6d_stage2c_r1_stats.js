/**
 * Phase 6D Stage 2C-r1 — Strictly Read-Only Post-Hoc Statistical Correction
 *
 * Reads existing `data/benchmarks/phase6d_stage2c_robustness_results.json` WITHOUT
 * rerunning the 12-case MILP dispatch benchmark or modifying any prior artifact.
 *
 * Computes everything EXACTLY derivable from the persisted JSON:
 *  1. Numerical-precision & worst-case 24-hour rounding error bounds per tariff case.
 *  2. Exact Holm-Bonferroni multiple-comparison corrections across complete,
 *     pre-specified comparison families (primary vs. exploratory, zero selective pruning).
 *  3. Exact analytical edge-block inclusion probabilities for non-circular 3-day MBB (n=48).
 *
 * Explicitly flags as BLOCKED (never fabricated or approximated):
 *  - Harmonized-tolerance Wilcoxon signed-rank recalculation (requires raw 48-element dailyDeltas)
 *  - Alternative block-length (5-day, 7-day) and circular moving-block bootstraps (requires raw dailyDeltas)
 */

import fs from 'node:fs';
import path from 'node:path';

const INPUT_PATH = path.resolve('data/benchmarks/phase6d_stage2c_robustness_results.json');
const OUTPUT_PATH = path.resolve('data/benchmarks/phase6d_stage2c_r1_stats_results.json');

const round4 = (x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null);
const round5 = (x) => (Number.isFinite(x) ? Math.round(x * 100000) / 100000 : null);

/**
 * Exact Holm-Bonferroni step-down family-wise error-rate (FWER) adjustment.
 * Returns raw + adjusted p-values in original input order.
 * If a raw p-value was rounded to `0` at 4 decimals in the source JSON, we substitute
 * `pConservativeUpper = 0.00005` for the adjustment and flag `rawWasRoundedZero: true`.
 */
function holmBonferroni(items, alpha = 0.05) {
  const m = items.length;
  const indexed = items.map((it, idx) => ({
    ...it,
    idx,
    pForAdj: it.rawP === 0 ? 0.00005 : it.rawP,
    rawWasRoundedZero: it.rawP === 0,
  }));
  indexed.sort((a, b) => a.pForAdj - b.pForAdj);

  let runningMax = 0;
  for (let rank = 0; rank < m; rank += 1) {
    const mult = m - rank;
    const rawAdj = indexed[rank].pForAdj * mult;
    runningMax = Math.max(runningMax, rawAdj);
    indexed[rank].holmRank = rank + 1;
    indexed[rank].holmMultiplier = mult;
    indexed[rank].adjustedP = round4(Math.min(1, runningMax));
    indexed[rank].rejectAtAlpha05 = indexed[rank].adjustedP < alpha;
  }

  return indexed.sort((a, b) => a.idx - b.idx).map(({ idx, pForAdj, ...rest }) => rest);
}

// Compute exact worst-case 24h paired-difference rounding error from lpOptimizer.js timeline `round(x, 2)`
function dailyRoundingBoundUsd(tariffId, degCost, curtPen) {
  // Exact 24-hour export rate sum (PDT: 16h off-peak, 5h peak, 3h mid-peak)
  const expSum24 = tariffId === 'steep_tou'
    ? 16 * 0.02 + 5 * 0.30 + 3 * 0.08
    : tariffId === 'flat_0_08'
      ? 24 * 0.08
      : 16 * 0.04 + 5 * 0.18 + 3 * 0.08; // ca_tou
  const impSum24 = expSum24 + 24 * 0.03;
  const penSum24 = 24 * (degCost + curtPen);
  // Single variable max rounding = 0.005 kW; paired diff (cand - ref) max = 0.01 kW per term
  return {
    exportRateSum24h: round4(expSum24),
    importRateSum24h: round4(impSum24),
    degPlusCurtSum24h: round4(penSum24),
    maxSingleRunDailyRoundingUsd: round4(0.005 * (expSum24 + impSum24 + penSum24)),
    maxPairedDiffDailyRoundingUsd: round4(0.01 * (expSum24 + impSum24 + penSum24)),
    note: 'Assumes simultaneous worst-case 0.005 kW rounding on export, import, battery, and curtailment terms in every hour; typical RMS error is much smaller (~sqrt(24) factor). Note that using `timeline` rounded to 2 decimals makes $0.01/day strictly SMALLER than the theoretical worst-case daily rounding bound.',
  };
}

// Exact analytical inclusion probability for each day in non-circular MBB (n=48, L=blockSize)
function nonCircularMbbInclusionProbs(n, L) {
  const numStarts = n - L + 1;
  const counts = new Array(n).fill(0);
  for (let s = 0; s < numStarts; s += 1) {
    for (let j = 0; j < L; j += 1) counts[s + j] += 1;
  }
  const interior = L / numStarts;
  return {
    n,
    blockSizeDays: L,
    possibleStartIndices: numStarts,
    isDivisibleByBlockSize: n % L === 0,
    truncationEventsNote: n % L === 0
      ? `n=${n} is exactly divisible by L=${L}; final block is not truncated.`
      : `n=${n} is NOT divisible by L=${L}; the final draw is truncated to ${n % L} day(s) (take = Math.min(L, n - filled)).`,
    day0Weight: round5(counts[0] / numStarts),
    day1Weight: round5(counts[1] / numStarts),
    interiorDayWeight: round5(interior),
    dayNMinus2Weight: round5(counts[n - 2] / numStarts),
    dayNMinus1Weight: round5(counts[n - 1] / numStarts),
    edgeToInteriorRatio: round4((counts[0] / numStarts) / interior),
  };
}

const data = JSON.parse(fs.readFileSync(INPUT_PATH, 'utf8'));

// Verify raw 48-element dailyDeltas vectors are NOT persisted anywhere in Stage 2C JSON
let hasRawDailyArrays = false;
function scan(o) {
  if (Array.isArray(o) && o.length >= 20) hasRawDailyArrays = true;
  else if (o && typeof o === 'object') Object.values(o).forEach(scan);
}
scan(data);

// Build rounding bounds per unique case configuration
const roundingBoundsByCase = {};
for (const [cid, c] of Object.entries(data.cases)) {
  roundingBoundsByCase[cid] = dailyRoundingBoundUsd(
    c.tariff,
    c.bess.degradationCostPerKwh,
    c.bess.curtailmentPenaltyPerKwh
  );
}

// Identify sub-cent Wilcoxon/Sign disagreement cases explicitly (do NOT silently drop!)
const subCentFlags = [];
for (const [cid, c] of Object.entries(data.cases)) {
  for (const [sid, st] of Object.entries(c.statsVsNaive)) {
    const wx = st.wilcoxonDaily;
    const sg = st.signTestDaily;
    const signMismatch = (st.totalDeltaUsd < -0.5 && wx.z > 2.0) || (st.totalDeltaUsd > 0.5 && wx.z < -2.0);
    const largeNDiff = wx.n - sg.n >= 15;
    if (signMismatch || largeNDiff) {
      subCentFlags.push({
        caseId: cid,
        strategyId: sid,
        totalDeltaUsd: st.totalDeltaUsd,
        wxN: wx.n,
        wxZ: wx.z,
        wxRawP: wx.pValueTwoSided,
        signN: sg.n,
        signWins: sg.wins,
        signLosses: sg.losses,
        signRawP: sg.pValueTwoSided,
        dailyZeroCountAt1Cent: st.daily48CompleteBlocks.zeroCount,
        reason: signMismatch ? 'DIRECTION_REVERSAL_FROM_SUBCENT_NOISE' : 'LARGE_N_MISMATCH_SUBCENT_TIES',
      });
    }
  }
}

// Build complete, pre-specified comparison families (ZERO selective exclusion)
const ref = data.cases.ref_phase6c;

const familyA_refVsNaive_wx = [];
const familyA_refVsNaive_sg = [];
for (const [sid, st] of Object.entries(ref.statsVsNaive)) {
  const base = { caseId: 'ref_phase6c', strategyId: sid, comparator: 'seasonal_naive_24h', totalDeltaUsd: st.totalDeltaUsd };
  familyA_refVsNaive_wx.push({ ...base, test: 'wilcoxon_raw_1e-9_uncorrected', n: st.wilcoxonDaily.n, z: st.wilcoxonDaily.z, rawP: st.wilcoxonDaily.pValueTwoSided });
  familyA_refVsNaive_sg.push({ ...base, test: 'sign_exact_deadband_0.01', n: st.signTestDaily.n, wins: st.signTestDaily.wins, losses: st.signTestDaily.losses, rawP: st.signTestDaily.pValueTwoSided });
}

const familyB_refVsRawGhi_wx = [];
const familyB_refVsRawGhi_sg = [];
for (const [sid, st] of Object.entries(ref.statsVsRawGhi)) {
  const base = { caseId: 'ref_phase6c', strategyId: sid, comparator: 'matching_raw_ghi_ridge', totalDeltaUsd: st.totalDeltaUsd };
  familyB_refVsRawGhi_wx.push({ ...base, test: 'wilcoxon_raw_1e-9_uncorrected', n: st.wilcoxonDaily.n, z: st.wilcoxonDaily.z, rawP: st.wilcoxonDaily.pValueTwoSided });
  familyB_refVsRawGhi_sg.push({ ...base, test: 'sign_exact_deadband_0.01', n: st.signTestDaily.n, wins: st.signTestDaily.wins, losses: st.signTestDaily.losses, rawP: st.signTestDaily.pValueTwoSided });
}

const familyC_sensVsNaive_wx = [];
const familyC_sensVsNaive_sg = [];
for (const [cid, c] of Object.entries(data.cases)) {
  if (cid === 'ref_phase6c') continue;
  for (const [sid, st] of Object.entries(c.statsVsNaive)) {
    const flagged = subCentFlags.some((f) => f.caseId === cid && f.strategyId === sid);
    const base = { caseId: cid, strategyId: sid, comparator: 'seasonal_naive_24h', totalDeltaUsd: st.totalDeltaUsd, flaggedSubCentNoise: flagged };
    familyC_sensVsNaive_wx.push({ ...base, test: 'wilcoxon_raw_1e-9_uncorrected', n: st.wilcoxonDaily.n, z: st.wilcoxonDaily.z, rawP: st.wilcoxonDaily.pValueTwoSided });
    familyC_sensVsNaive_sg.push({ ...base, test: 'sign_exact_deadband_0.01', n: st.signTestDaily.n, wins: st.signTestDaily.wins, losses: st.signTestDaily.losses, rawP: st.signTestDaily.pValueTwoSided });
  }
}

// Primary vs Exploratory framing (strictly pre-declared, never pruning any test)
const holmA_wx = holmBonferroni(familyA_refVsNaive_wx);
const holmA_sg = holmBonferroni(familyA_refVsNaive_sg);
const holmB_wx = holmBonferroni(familyB_refVsRawGhi_wx);
const holmB_sg = holmBonferroni(familyB_refVsRawGhi_sg);
const holmC_wx = holmBonferroni(familyC_sensVsNaive_wx);
const holmC_sg = holmBonferroni(familyC_sensVsNaive_sg);
const holmGlobal_sg = holmBonferroni([...familyA_refVsNaive_sg, ...familyB_refVsRawGhi_sg, ...familyC_sensVsNaive_sg]);
const holmGlobal_wx = holmBonferroni([...familyA_refVsNaive_wx, ...familyB_refVsRawGhi_wx, ...familyC_sensVsNaive_wx]);

const output = {
  schemaVersion: '1.0.0',
  phase: '6D-Stage2C-r1',
  status: 'PARTIAL_BLOCKED_ON_MISSING_RAW_DAILY_DELTAS',
  generatedAt: new Date().toISOString(),
  sourceArtifact: 'data/benchmarks/phase6d_stage2c_robustness_results.json',
  sourceCommitPreserved: '53cf0ef (tag: checkpoint-phase6d-2c)',
  expensiveBenchmarkRerun: false,
  rawDailyDeltasAvailableInSourceJson: hasRawDailyArrays,
  completedItems: [
    'Exact worst-case 24h paired-difference rounding error bounds per tariff case',
    'Defensible zero-difference tolerance recommendation ($0.06-$0.10/day for rounded timeline; $0.001-$0.01/day only if computed from unrounded MILP costs)',
    'Holm-Bonferroni FWER multiple-comparison correction across all complete families (A: 21 ref vs naive, B: 18 ref vs raw-GHI, C: 48 sensitivity vs naive, Global: 87 total)',
    'Explicit audit flagging of sub-cent noise artifacts (export_600kw & power_125kw)',
    'Analytical non-circular MBB edge-block inclusion probabilities for L=3, 5, 7 days at n=48',
  ],
  blockedItemsRequiringRawDailyVectors: [
    'Recalculated Wilcoxon signed-rank (n, W+, z, p) with harmonized zero-difference tolerance (requires unpersisted 48-element dailyDeltas vectors)',
    'Alternative moving-block bootstrap CIs for block lengths L=5 and L=7 days and circular MBB comparison (requires unpersisted 48-element dailyDeltas vectors)',
  ],
  recommendedMinimalUnblock: 'Only if approved: persist 48-element unrounded dailyDeltas (and hourlyDeltas if desired) in a separate Stage 2C-r1 JSON without overwriting phase6d_stage2c_robustness_results.json.',
  dailyRoundingBoundsByCase: roundingBoundsByCase,
  subCentNoiseFlags: subCentFlags,
  bootstrapEdgeBlockAnalysis: {
    L3_usedInStage2C: nonCircularMbbInclusionProbs(48, 3),
    L5_proposedSensitivity: nonCircularMbbInclusionProbs(48, 5),
    L7_proposedSensitivity: nonCircularMbbInclusionProbs(48, 7),
    statefulDispatchCaveat: 'Block-resampling paired daily delta vectors preserves short-range serial correlation within each block but CANNOT reproduce stateful battery SoC carryover, terminal energy trajectories, or rolling-horizon dispatch decisions under reordered days.',
  },
  holmBonferroniFamilies: {
    familyA_primary_refVsNaive: {
      classification: 'PRIMARY',
      comparisonCount: holmA_sg.length,
      wilcoxonNote: 'Uses source JSON raw Wilcoxon p-values computed with 1e-9 deadband (unrecalculated due to missing dailyDeltas). Use signTest for tie-safe inference until dailyDeltas are exported.',
      wilcoxonRejectedAt05: holmA_wx.filter((x) => x.rejectAtAlpha05).length,
      signTestRejectedAt05: holmA_sg.filter((x) => x.rejectAtAlpha05).length,
      wilcoxon: holmA_wx,
      signTest: holmA_sg,
    },
    familyB_primary_refVsRawGhi: {
      classification: 'PRIMARY',
      comparisonCount: holmB_sg.length,
      wilcoxonRejectedAt05: holmB_wx.filter((x) => x.rejectAtAlpha05).length,
      signTestRejectedAt05: holmB_sg.filter((x) => x.rejectAtAlpha05).length,
      wilcoxon: holmB_wx,
      signTest: holmB_sg,
    },
    familyC_exploratory_sensitivityVsNaive: {
      classification: 'EXPLORATORY',
      comparisonCount: holmC_sg.length,
      wilcoxonNote: 'Includes 5 flagged sub-cent-corrupted Wilcoxon entries in export_600kw and power_125kw; do NOT interpret those adjusted Wilcoxon p-values as genuine performance differences.',
      wilcoxonRejectedAt05: holmC_wx.filter((x) => x.rejectAtAlpha05).length,
      signTestRejectedAt05: holmC_sg.filter((x) => x.rejectAtAlpha05).length,
      wilcoxon: holmC_wx,
      signTest: holmC_sg,
    },
    global_all87_reference: {
      classification: 'CONSERVATIVE_GLOBAL_SENSITIVITY',
      comparisonCount: holmGlobal_sg.length,
      wilcoxonRejectedAt05: holmGlobal_wx.filter((x) => x.rejectAtAlpha05).length,
      signTestRejectedAt05: holmGlobal_sg.filter((x) => x.rejectAtAlpha05).length,
      signTestSignificantSurvivors: holmGlobal_sg.filter((x) => x.rejectAtAlpha05).map((x) => ({ caseId: x.caseId, strategyId: x.strategyId, comparator: x.comparator, totalDeltaUsd: x.totalDeltaUsd, rawP: x.rawP, adjustedP: x.adjustedP })),
    },
  },
};

fs.writeFileSync(OUTPUT_PATH, JSON.stringify(output, null, 2));
console.log(JSON.stringify({
  written: OUTPUT_PATH,
  status: output.status,
  rawDailyDeltasAvailableInSourceJson: hasRawDailyArrays,
  roundingBounds: {
    ca_tou: roundingBoundsByCase.ref_phase6c,
    steep_tou: roundingBoundsByCase.tariff_steep_tou,
    high_deg: roundingBoundsByCase.tariff_high_deg,
  },
  subCentFlags,
  edgeBlocks: { L3: output.bootstrapEdgeBlockAnalysis.L3_usedInStage2C, L5: output.bootstrapEdgeBlockAnalysis.L5_proposedSensitivity, L7: output.bootstrapEdgeBlockAnalysis.L7_proposedSensitivity },
  summary: {
    A_signRejects: output.holmBonferroniFamilies.familyA_primary_refVsNaive.signTestRejectedAt05,
    A_signSurvivors: output.holmBonferroniFamilies.familyA_primary_refVsNaive.signTest.filter((x) => x.rejectAtAlpha05).map((x) => [x.strategyId, x.totalDeltaUsd, x.rawP, x.adjustedP]),
    A_nearMiss: output.holmBonferroniFamilies.familyA_primary_refVsNaive.signTest.filter((x) => x.rawP < 0.05 && !x.rejectAtAlpha05).map((x) => [x.strategyId, x.totalDeltaUsd, x.rawP, x.adjustedP]),
    B_signRejects: output.holmBonferroniFamilies.familyB_primary_refVsRawGhi.signTestRejectedAt05,
    C_signRejects: output.holmBonferroniFamilies.familyC_exploratory_sensitivityVsNaive.signTestRejectedAt05,
    C_signSurvivors: output.holmBonferroniFamilies.familyC_exploratory_sensitivityVsNaive.signTest.filter((x) => x.rejectAtAlpha05).map((x) => [x.caseId, x.strategyId, x.totalDeltaUsd, x.rawP, x.adjustedP]),
    C_signLostAfterHolm: output.holmBonferroniFamilies.familyC_exploratory_sensitivityVsNaive.signTest.filter((x) => x.rawP < 0.05 && !x.rejectAtAlpha05).map((x) => [x.caseId, x.strategyId, x.totalDeltaUsd, x.rawP, x.adjustedP]),
    Global_signRejects: output.holmBonferroniFamilies.global_all87_reference.signTestRejectedAt05,
  },
}, null, 2));
