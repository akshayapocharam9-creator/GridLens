import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CSV_PATH = path.resolve('data/benchmarks/pvdaq_2107_2024_hourly.csv');
const MANIFEST_PATH = path.resolve('data/benchmarks/pvdaq_2107_2024_manifest.json');

test('NREL PVDAQ 2107 (2024) solar benchmark CSV and manifest pass integrity and unit conversion checks', () => {
  assert.ok(fs.existsSync(CSV_PATH));
  assert.ok(fs.existsSync(MANIFEST_PATH));

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.doi, '10.25984/1846021');
  assert.equal(manifest.license, 'CC-BY-4.0');
  assert.ok(manifest.noteOnNist.includes('NIST'));

  const bytes = fs.readFileSync(CSV_PATH);
  const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
  assert.equal(actualSha, manifest.derivedFiles.hourlyCsv.sha256);

  const lines = bytes.toString('utf8').trim().split(/\r?\n/);
  const headers = lines[0].split(',');
  const rows = lines.slice(1);
  assert.equal(rows.length, manifest.hourlySummary.totalHours);

  const idx = Object.fromEntries(headers.map((h, i) => [h, i]));
  const seen = new Set();
  let completeMeter = 0;
  let completeWeather = 0;
  let incomplete = 0;

  for (const line of rows) {
    const c = line.split(',');
    const ts = c[idx.ts];
    assert.ok(!seen.has(ts), `Duplicate timestamp ${ts}`);
    seen.add(ts);

    const isComplete = c[idx.is_complete_hour] === '1';
    const hasIrr = c[idx.has_irradiance] === '1';
    if (isComplete) {
      completeMeter += 1;
      assert.ok(Number(c[idx.meter_samples]) >= 3);
      assert.ok(c[idx.power_kw] !== '');
      const p = Number(c[idx.power_kw]);
      assert.ok(p >= 0 && p <= 950, `Unexpected AC power ${p} kW`);
    } else {
      incomplete += 1;
      assert.equal(c[idx.power_kw], '');
    }

    if (hasIrr) {
      assert.ok(c[idx.poa_irradiance_wm2] !== '');
      if (isComplete) completeWeather += 1;
    } else {
      assert.equal(c[idx.poa_irradiance_wm2], '', 'Missing irradiance must stay empty, never 0');
    }

    // Confirm Fahrenheit -> Celsius conversion sanity (California 2024: roughly -5°C to +45°C)
    if (c[idx.ambient_temp_c] !== '') {
      const tC = Number(c[idx.ambient_temp_c]);
      assert.ok(tC > -5 && tC < 45, `Ambient temp looks unconverted: ${tC}`);
    }
  }

  assert.equal(completeMeter, manifest.hourlySummary.completeMeterHours);
  assert.equal(completeWeather, manifest.hourlySummary.completeMeterAndIrradianceHours);
  assert.equal(incomplete, manifest.hourlySummary.incompleteMeterHours);
});
