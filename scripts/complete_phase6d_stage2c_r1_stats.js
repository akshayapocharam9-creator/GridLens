/**
 * Complete Phase 6D Stage 2C-r1 statistical correction from recovered unrounded
 * 48-element paired daily-delta vectors (`phase6d_stage2c_r1_daily_deltas.json`).
 *
 * Reads ONLY the verified daily-deltas artifact — zero MILP reruns!
 * Writes `data/benchmarks/phase6d_stage2c_r1_complete_statistical_results.json`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  holmBonferroni,
  lag1Autocorrelation,
  movingBlockBootstrap,
  signTest,
  wilcoxonSignedRank,
} from './lib/stage2c_r1_stats_lib.js';

const INPUT_PATH = path.resolve('data/benchmarks/phase6d_stage2c_r1_daily_deltas.json');
const OUTPUT_PATH = path.resolve('data/benchmarks/phase6d_stage2c_r1_complete_statistical_results.json');

// Primary deadband for UNROUNDED MILP-flow paired daily differences:
//  - Solver mip_rel_gap = 1e-6 on ~$250-$400/day objective => ~$0.0004/day numerical noise.
//  - Using $0.01/day (1 cent) cleanly exceeds solver tolerance by >20x without dropping genuine effects!
// Also compute sensitivity at $0.001, $0.01, and $0.06/day (the latter matches rounded-timeline worst-case).
const PRIMARY_UNROUNDED_TOL_USD = 0.01;
const SENSITIVITY_TOLS_USD = [0.001, 0.01, 0.06];
const BLOCK_LENGTHS = [3, 5, 7];
const BOOT_SEED = 20261227;
const BOOT_RESAMPLES = 10000;

const round2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
const round6 = (x) => (Number.isFinite(x) ? Math.round(x * 1_000_000) / 1_000_000 : null);

const src = JSON.parse(fs.readFileSync(INPUT_PATH, 'utf8'));
assert.equal(src.comparisonCount, 87, `Expected 87 comparisons, got ${src.comparisonCount}`);
assert.equal(src.timeline.completeDailyBlockCount, 48);

// 1. Validate raw daily-deltas integrity & inspect actual sub-cent noise distribution
const subCentHistogram = { le_1e6: 0, bt_1e6_1e3: 0, bt_1e3_1e2: 0, bt_1e2_6e2: 0, gt_6e2: 0 };
const roundedVsUnroundedDiffMax = { maxAbsDiffUsd: 0 };
const totalDailyValues = src.comparisons.length * 48;

for (const comp of src.comparisons) {
  assert.equal(comp.unroundedDailyDeltas.length, 48, `Bad length in ${comp.caseId}/${comp.strategyId}`);
  assert.equal(comp.roundedDailyDeltas.length, 48);
  assert.ok(comp.unroundedDailyDeltas.every((x) => Number.isFinite(x)));
  for (let d = 0; d < 48; d += 1) {
    const ad = Math.abs(comp.unroundedDailyDeltas[d]);
    if (ad <= 1e-6) subCentHistogram.le_1e6 += 1;
    else if (ad <= 1e-3) subCentHistogram.bt_1e6_1e3 += 1;
    else if (ad <= 1e-2) subCentHistogram.bt_1e3_1e2 += 1;
    else if (ad <= 0.06) subCentHistogram.bt_1e2_6e2 += 1;
    else subCentHistogram.gt_6e2 += 1;

    const rdDiff = Math.abs(comp.unroundedDailyDeltas[d] - comp.roundedDailyDeltas[d]);
    if (rdDiff > roundedVsUnroundedDiffMax.maxAbsDiffUsd) {
      roundedVsUnroundedDiffMax.maxAbsDiffUsd = rdDiff;
      roundedVsUnroundedDiffMax.example = { caseId: comp.caseId, strategyId: comp.strategyId, day: d, unrounded: round6(comp.unroundedDailyDeltas[d]), rounded: comp.roundedDailyDeltas[d] };
    }
  }
}

// Verify daily block uniqueness & ordering
assert.equal(src.timeline.dailyBlocks.length, 48);
const seenBlocks = new Set();
for (let i = 0; i < 48; i += 1) {
  const b = src.timeline.dailyBlocks[i];
  assert.ok(!seenBlocks.has(b.fromUtc));
  seenBlocks.add(b.fromUtc);
  if (i > 0) {
    assert.equal(Date.parse(b.fromUtc) - Date.parse(src.timeline.dailyBlocks[i - 1].fromUtc), 24 * 3_600_000);
  }
}

// 2. Compute complete stats per comparison
const evaluated = src.comparisons.map((comp) => {
  const u = comp.unroundedDailyDeltas;
  const r = comp.roundedDailyDeltas;
  const totalUnrounded = round2(u.reduce((s, x) => s + x, 0) + comp.tail2hUnroundedDeltaUsd);

  const wxPrimary = wilcoxonSignedRank(u, { zeroTolerance: PRIMARY_UNROUNDED_TOL_USD });
  const sgPrimary = signTest(u, { zeroTolerance: PRIMARY_UNROUNDED_TOL_USD });

  const toleranceSensitivity = {};
  for (const tol of SENSITIVITY_TOLS_USD) {
    toleranceSensitivity[`tol_${tol}`] = {
      unroundedWilcoxon: wilcoxonSignedRank(u, { zeroTolerance: tol }),
      unroundedSignTest: signTest(u, { zeroTolerance: tol }),
      roundedWilcoxon: wilcoxonSignedRank(r, { zeroTolerance: tol }),
    };
  }

  const bootstraps = { nonCircular: {}, circular: {} };
  for (const L of BLOCK_LENGTHS) {
    bootstraps.nonCircular[`L${L}`] = movingBlockBootstrap(u, { blockSize: L, circular: false, resamples: BOOT_RESAMPLES, seed: BOOT_SEED });
    bootstraps.circular[`L${L}`] = movingBlockBootstrap(u, { blockSize: L, circular: true, resamples: BOOT_RESAMPLES, seed: BOOT_SEED });
  }

  return {
    caseId: comp.caseId,
    family: comp.family,
    strategyId: comp.strategyId,
    comparatorId: comp.comparatorId,
    totalUnroundedDeltaUsd: totalUnrounded,
    originalAggregateDeltaUsd: comp.originalAggregateDeltaUsd,
    tail2hUnroundedDeltaUsd: round6(comp.tail2hUnroundedDeltaUsd),
    lag1Autocorrelation: lag1Autocorrelation(u),
    economicallyIndistinguishableFromZero: Math.abs(totalUnrounded) < 5 && sgPrimary.n <= 6,
    wilcoxonPrimaryUnrounded_0_01: wxPrimary,
    signTestPrimaryUnrounded_0_01: sgPrimary,
    toleranceSensitivity,
    bootstraps,
  };
});

// 3. Apply exact Holm-Bonferroni correction across the pre-defined families (zero redefinition!)
function applyFamilyHolm(familyKey, classification) {
  const subset = evaluated.filter((e) => e.family === familyKey);
  const wxItems = subset.map((e) => ({
    caseId: e.caseId,
    strategyId: e.strategyId,
    comparatorId: e.comparatorId,
    totalDeltaUsd: e.totalUnroundedDeltaUsd,
    n: e.wilcoxonPrimaryUnrounded_0_01.n,
    zeroCount: e.wilcoxonPrimaryUnrounded_0_01.zeroCount,
    wPlus: e.wilcoxonPrimaryUnrounded_0_01.wPlus,
    wMinus: e.wilcoxonPrimaryUnrounded_0_01.wMinus,
    wStat: e.wilcoxonPrimaryUnrounded_0_01.wStat,
    z: e.wilcoxonPrimaryUnrounded_0_01.z,
    rawP: e.wilcoxonPrimaryUnrounded_0_01.pValueTwoSided,
  }));
  const sgItems = subset.map((e) => ({
    caseId: e.caseId,
    strategyId: e.strategyId,
    comparatorId: e.comparatorId,
    totalDeltaUsd: e.totalUnroundedDeltaUsd,
    n: e.signTestPrimaryUnrounded_0_01.n,
    wins: e.signTestPrimaryUnrounded_0_01.wins,
    losses: e.signTestPrimaryUnrounded_0_01.losses,
    zeroCount: e.signTestPrimaryUnrounded_0_01.zeroCount,
    rawP: e.signTestPrimaryUnrounded_0_01.pValueTwoSided,
  }));

  const wxHolm = holmBonferroni(wxItems, 0.05);
  const sgHolm = holmBonferroni(sgItems, 0.05);

  return {
    familyKey,
    classification,
    comparisonCount: subset.length,
    wilcoxonNormalApproxValidCount: wxHolm.filter((x) => !x.excludedNullP).length,
    wilcoxonExcludedSmallNCount: wxHolm.filter((x) => x.excludedNullP).length,
    wilcoxonRejectedAt05: wxHolm.filter((x) => x.rejectAtAlpha05).length,
    signTestRejectedAt05: sgHolm.filter((x) => x.rejectAtAlpha05).length,
    wilcoxonHolm: wxHolm,
    signTestHolm: sgHolm,
  };
}

const families = {
  familyA_primary_refVsNaive: applyFamilyHolm('familyA_primary_refVsNaive', 'PRIMARY'),
  familyB_primary_refVsRawGhi: applyFamilyHolm('familyB_primary_refVsRawGhi', 'PRIMARY'),
  familyC_exploratory_sensitivityVsNaive: applyFamilyHolm('familyC_exploratory_sensitivityVsNaive', 'EXPLORATORY'),
};

const output = {
  schemaVersion: '1.0.0',
  phase: '6D-Stage2C-r1-complete',
  status: 'COMPLETE',
  generatedAt: new Date().toISOString(),
  provenance: src.provenance,
  methodology: {
    primaryZeroToleranceUsd: PRIMARY_UNROUNDED_TOL_USD,
    primaryToleranceJustification: 'Applied to UNROUNDED MILP-flow daily deltas (zero 2-decimal timeline rounding). Exceeds HiGHS mip_rel_gap=1e-6 numerical noise (~$0.0004/day) by >20x while preserving genuine multi-cent economic differences. Sensitivity reported at $0.001, $0.01, and $0.06/day (the $0.06 threshold bounds worst-case 24h rounded-timeline drift).',
    sensitivityTolerancesUsd: SENSITIVITY_TOLS_USD,
    bootstrapConfig: {
      blockLengthsDays: BLOCK_LENGTHS,
      variants: ['nonCircular', 'circular'],
      resamples: BOOT_RESAMPLES,
      seed: BOOT_SEED,
      caveat: 'Resampling paired daily delta vectors preserves short-range autocorrelation within each L-day block ONLY; it cannot reproduce stateful battery SoC carryover, terminal energy coupling, or rolling-horizon dispatch re-optimization under reordered days.',
    },
    multipleTestingCorrection: 'Holm-Bonferroni step-down FWER (alpha=0.05) across the exact pre-defined Families A (21), B (18), and C (48). Zero post-hoc family redefinition.',
    temporalDependenceCaveat: 'Wilcoxon and Sign tests treat the 48 consecutive 24-hour blocks as independent/exchangeable despite stateful battery SoC carryover and multi-day weather persistence (see lag1Autocorrelation diagnostics).',
  },
  noiseDiagnostics: {
    totalDailyDeltaObservations: totalDailyValues,
    unroundedAbsMagnitudeHistogram: subCentHistogram,
    maxRoundedVsUnroundedDailyDiffUsd: round6(roundedVsUnroundedDiffMax.maxAbsDiffUsd),
    maxRoundedVsUnroundedExample: roundedVsUnroundedDiffMax.example,
  },
  families,
  comparisons: evaluated,
};

fs.writeFileSync(OUTPUT_PATH, JSON.stringify(output, null, 2));

console.log('=== STAGE 2C-r1 COMPLETE STATISTICAL RESULTS ===');
console.log('Written:', OUTPUT_PATH);
console.log('Noise histogram (total=', totalDailyValues, '):', JSON.stringify(subCentHistogram));
console.log('Max |unrounded - rounded| daily diff:', round6(roundedVsUnroundedDiffMax.maxAbsDiffUsd), JSON.stringify(roundedVsUnroundedDiffMax.example));
for (const [k, f] of Object.entries(families)) {
  console.log(`\n[${k}] (${f.classification}, m=${f.comparisonCount}): wxValid=${f.wilcoxonNormalApproxValidCount} wxExclSmallN=${f.wilcoxonExcludedSmallNCount} wxRej=${f.wilcoxonRejectedAt05} sgRej=${f.signTestRejectedAt05}`);
  const wxSurv = f.wilcoxonHolm.filter((x) => x.rejectAtAlpha05);
  if (wxSurv.length && wxSurv.length <= 10) {
    for (const s of wxSurv) console.log(`  WX SURVIVOR: ${s.caseId}/${s.strategyId} d=$${s.totalDeltaUsd} n=${s.n} z=${s.z} rawP=${s.rawP} adjP=${s.adjustedP}`);
  }
  const sgSurv = f.signTestHolm.filter((x) => x.rejectAtAlpha05);
  if (sgSurv.length && sgSurv.length <= 10) {
    for (const s of sgSurv) console.log(`  SG SURVIVOR: ${s.caseId}/${s.strategyId} d=$${s.totalDeltaUsd} ${s.wins}W/${s.losses}L rawP=${s.rawP} adjP=${s.adjustedP}`);
  }
}

console.log('\n--- Previously Flagged Artifact Rows (export_600kw & power_125kw) ---');
for (const e of evaluated.filter((x) => x.caseId === 'export_600kw' || x.caseId === 'power_125kw')) {
  console.log(`  ${e.caseId}/${e.strategyId}: d=$${e.totalUnroundedDeltaUsd} | wx_0.01=(n=${e.wilcoxonPrimaryUnrounded_0_01.n}, z=${e.wilcoxonPrimaryUnrounded_0_01.z}, p=${e.wilcoxonPrimaryUnrounded_0_01.pValueTwoSided}, note=${e.wilcoxonPrimaryUnrounded_0_01.note || 'ok'}) | sg_0.01=(n=${e.signTestPrimaryUnrounded_0_01.n}, ${e.signTestPrimaryUnrounded_0_01.wins}W/${e.signTestPrimaryUnrounded_0_01.losses}L, p=${e.signTestPrimaryUnrounded_0_01.pValueTwoSided}) | indist=${e.economicallyIndistinguishableFromZero} | L7_circ=[${e.bootstraps.circular.L7.ci95LowUsd}, ${e.bootstraps.circular.L7.ci95HighUsd}]`);
}

console.log('\n--- Key Cases Bootstrap L=3 vs L=5 vs L=7 (Non-Circular vs Circular) ---');
const keys = [
  ['ref_phase6c', 'physics_ridge_hd_icon_seamless'],
  ['ref_phase6c', 'physics_hay_davies_icon_seamless'],
  ['ref_phase6c', 'physics_hay_davies_ecmwf_ifs025'],
  ['export_400kw', 'physics_ridge_hd_ecmwf_ifs025'],
  ['power_500kw', 'physics_hay_davies_ecmwf_ifs025'],
  ['power_500kw', 'physics_ridge_hd_ecmwf_ifs025'],
  ['bess_2000kwh', 'physics_hay_davies_ecmwf_ifs025'],
  ['bess_2000kwh', 'physics_isotropic_ecmwf_ifs025'],
  ['bess_2000kwh', 'physics_ridge_hd_ecmwf_ifs025'],
  ['tariff_steep_tou', 'physics_hay_davies_ecmwf_ifs025'],
  ['tariff_steep_tou', 'physics_hay_davies_icon_seamless'],
];
for (const [cid, sid] of keys) {
  const e = evaluated.find((x) => x.caseId === cid && x.strategyId === sid && x.comparatorId === 'seasonal_naive_24h');
  if (!e) continue;
  console.log(`  ${cid}/${sid} (d=$${e.totalUnroundedDeltaUsd}, ac1=${e.lag1Autocorrelation}, wx_z=${e.wilcoxonPrimaryUnrounded_0_01.z}, wx_p=${e.wilcoxonPrimaryUnrounded_0_01.pValueTwoSided}):`);
  console.log(`    NC: L3=[${e.bootstraps.nonCircular.L3.ci95LowUsd},${e.bootstraps.nonCircular.L3.ci95HighUsd}] L5=[${e.bootstraps.nonCircular.L5.ci95LowUsd},${e.bootstraps.nonCircular.L5.ci95HighUsd}] L7=[${e.bootstraps.nonCircular.L7.ci95LowUsd},${e.bootstraps.nonCircular.L7.ci95HighUsd}]`);
  console.log(`    CR: L3=[${e.bootstraps.circular.L3.ci95LowUsd},${e.bootstraps.circular.L3.ci95HighUsd}] L5=[${e.bootstraps.circular.L5.ci95LowUsd},${e.bootstraps.circular.L5.ci95HighUsd}] L7=[${e.bootstraps.circular.L7.ci95LowUsd},${e.bootstraps.circular.L7.ci95HighUsd}]`);
}
