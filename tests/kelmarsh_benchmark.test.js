import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CSV_PATH = path.resolve('data/benchmarks/kelmarsh_wt1_2017_hourly.csv');
const MANIFEST_PATH = path.resolve('data/benchmarks/kelmarsh_wt1_2017_manifest.json');

test('Kelmarsh 1 (2017) derived benchmark CSV and manifest pass integrity and quality gates', () => {
  assert.ok(fs.existsSync(CSV_PATH), 'Derived hourly CSV must exist');
  assert.ok(fs.existsSync(MANIFEST_PATH), 'Manifest JSON must exist');

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.doi, '10.5281/zenodo.16807551');
  assert.equal(manifest.license, 'CC-BY-4.0');
  assert.equal(manifest.aggregationRules.minValidSubhourlySamples, 5);
  assert.equal(manifest.sourceFiles.signalMappingCsv.matchedHeaders, '60/60');

  // Verify CSV SHA-256 matches manifest
  const csvBytes = fs.readFileSync(CSV_PATH);
  const actualSha = crypto.createHash('sha256').update(csvBytes).digest('hex');
  assert.equal(actualSha, manifest.derivedFiles.hourlyCsv.sha256);

  const lines = csvBytes.toString('utf8').trim().split(/\r?\n/);
  const headers = lines[0].split(',');
  const rows = lines.slice(1);
  assert.equal(rows.length, 8760, '2017 must have exactly 8,760 UTC hourly rows');

  const idx = Object.fromEntries(headers.map((h, i) => [h, i]));
  const seen = new Set();
  let complete = 0;
  let incomplete = 0;
  let negPreserved = 0;
  let overRatedPreserved = 0;
  let stopHours = 0;

  for (const line of rows) {
    const c = line.split(',');
    const ts = c[idx.ts];
    assert.ok(!seen.has(ts), `Duplicate timestamp: ${ts}`);
    seen.add(ts);

    const validSamples = Number(c[idx.valid_samples]);
    const isComplete = c[idx.is_complete_hour] === '1';
    const powerRaw = c[idx.power_kw];
    const flags = c[idx.quality_flags];

    if (validSamples >= 5) {
      assert.equal(isComplete, true);
      assert.ok(powerRaw !== '', `Complete hour ${ts} must have power_kw`);
      const p = Number(powerRaw);
      assert.ok(Number.isFinite(p));
      if (p < 0) {
        negPreserved += 1;
        assert.ok(flags.includes('negative_parasitic_power'));
      }
      if (p > 2050) {
        overRatedPreserved += 1;
        assert.ok(flags.includes('over_rated_transient'));
      }
      complete += 1;
    } else {
      assert.equal(isComplete, false);
      assert.equal(powerRaw, '', `Incomplete hour ${ts} must NOT silently fill power_kw`);
      assert.ok(flags.includes('incomplete_hour'));
      incomplete += 1;
    }

    if (c[idx.is_stop_hour] === '1') {
      stopHours += 1;
      assert.ok(Number(c[idx.stop_events]) > 0);
    }
  }

  assert.equal(complete, manifest.hourlySummary.completeHours);
  assert.equal(incomplete, manifest.hourlySummary.incompleteHours);
  assert.equal(negPreserved, manifest.hourlySummary.negativeParasiticMeanHours);
  assert.equal(overRatedPreserved, manifest.hourlySummary.overRatedMeanHours);
  assert.equal(stopHours, manifest.hourlySummary.stopOverlapHours);
  assert.ok(negPreserved > 0, 'Real parasitic negative power hours must be preserved');
  assert.ok(stopHours > 0, 'Real stop-event overlap hours must be preserved');
});
