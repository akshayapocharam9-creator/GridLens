import test from 'node:test';
import assert from 'node:assert/strict';
import {
  holmBonferroni,
  lag1Autocorrelation,
  movingBlockBootstrap,
  signTest,
  wilcoxonSignedRank,
} from '../scripts/lib/stage2c_r1_stats_lib.js';

test('wilcoxonSignedRank and signTest apply harmonized deadband and handle all-zero / small-n vectors', () => {
  const subCentNoise = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 0.0003 : -0.0002));
  const wxNoise = wilcoxonSignedRank(subCentNoise, { zeroTolerance: 0.01 });
  const sgNoise = signTest(subCentNoise, { zeroTolerance: 0.01 });
  assert.equal(wxNoise.n, 0);
  assert.equal(wxNoise.zeroCount, 40);
  assert.equal(wxNoise.pValueTwoSided, 1);
  assert.equal(sgNoise.n, 0);
  assert.equal(sgNoise.pValueTwoSided, 1);

  // Small non-zero count returns explicit note instead of invalid normal approx
  const small = [0, 0, 0, 5.2, -1.1, 2.0];
  const wxSmall = wilcoxonSignedRank(small, { zeroTolerance: 0.01 });
  assert.equal(wxSmall.n, 3);
  assert.equal(wxSmall.pValueTwoSided, null);
  assert.equal(wxSmall.note, 'too_few_nonzero_pairs_for_normal_approx');
  const sgSmall = signTest(small, { zeroTolerance: 0.01 });
  assert.equal(sgSmall.n, 3);
  assert.equal(sgSmall.wins, 2);
  assert.equal(sgSmall.losses, 1);
  assert.equal(sgSmall.pValueTwoSided, 1);
});

test('wilcoxonSignedRank computes exact mid-ranks and tie variance correction', () => {
  // Hand-checked example: [-2, -2, 2, 4, 4, 6, 8, 10] (n=8)
  // |d|: 2(x3 -> avg rank 2.0), 4(x2 -> avg rank 4.5), 6(6), 8(7), 10(8)
  // W+ = 2.0 + 4.5 + 4.5 + 6 + 7 + 8 = 32.0; W- = 2.0 + 2.0 = 4.0; W+ + W- = 36 = 8*9/2
  // tieCorr = (27-3)/48 + (8-2)/48 = 0.5 + 0.125 = 0.625; varW = 51 - 0.625 = 50.375
  // z = (32 - 18) / sqrt(50.375) = 1.97252...
  const d = [-2, -2, 2, 4, 4, 6, 8, 10];
  const res = wilcoxonSignedRank(d, { zeroTolerance: 1e-6 });
  assert.equal(res.n, 8);
  assert.equal(res.wPlus, 32);
  assert.equal(res.wMinus, 4);
  assert.equal(res.wStat, 4);
  assert.ok(Math.abs(res.z - 14 / Math.sqrt(50.375)) < 1e-3);
});

test('holmBonferroni preserves order, enforces monotonicity, and excludes null p-values cleanly', () => {
  const items = [
    { id: 'a', rawP: 0.04 },
    { id: 'b', rawP: 0.01 },
    { id: 'c', rawP: 0.03 },
    { id: 'd', rawP: null },
  ];
  const out = holmBonferroni(items, 0.05);
  assert.equal(out.length, 4);
  // Sorted valid: b (0.01*3=0.03), c (0.03*2=0.06), a (0.04*1=0.04 -> monotone max 0.06)
  assert.equal(out[1].adjustedP, 0.03);
  assert.equal(out[1].rejectAtAlpha05, true);
  assert.equal(out[2].adjustedP, 0.06);
  assert.equal(out[2].rejectAtAlpha05, false);
  assert.equal(out[0].adjustedP, 0.06);
  assert.equal(out[0].rejectAtAlpha05, false);
  assert.equal(out[3].adjustedP, null);
  assert.equal(out[3].excludedNullP, true);
});

test('movingBlockBootstrap supports deterministic circular and non-circular resampling', () => {
  const series = Array.from({ length: 48 }, (_, i) => (i % 6 < 3 ? 2.5 : -0.5));
  const nc1 = movingBlockBootstrap(series, { blockSize: 5, circular: false, resamples: 2000, seed: 42 });
  const nc2 = movingBlockBootstrap(series, { blockSize: 5, circular: false, resamples: 2000, seed: 42 });
  assert.deepEqual(nc1, nc2);
  assert.equal(nc1.possibleStartCount, 44);
  assert.equal(nc1.finalBlockTruncatedDays, 3);

  const ci1 = movingBlockBootstrap(series, { blockSize: 5, circular: true, resamples: 2000, seed: 42 });
  assert.equal(ci1.circular, true);
  assert.equal(ci1.possibleStartCount, 48);
  assert.equal(ci1.finalBlockTruncatedDays, 3);
  assert.ok(ci1.ci95LowUsd <= ci1.ci95HighUsd);

  const ac = lag1Autocorrelation(series);
  assert.ok(Number.isFinite(ac) && ac >= -1 && ac <= 1);
});
