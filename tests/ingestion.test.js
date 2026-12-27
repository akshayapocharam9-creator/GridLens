import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../backend/src/db/database.js';
import { detectTimeGaps, ingestTelemetryBatch, parseCsv, validateReading } from '../backend/src/services/ingestion.js';

const solarAsset = { id: 'PV-TEST-01', type: 'solar', rated_capacity_kw: 50, nominal_voltage_v: 415 };

test('parseCsv handles BOM, quoted headers, CRLF, and rejects malformed/empty input', () => {
  const rows = parseCsv('\uFEFFtimestamp,power_kw,note\r\n2026-01-01T00:00:00Z,12.5,"ok, normal"\r\n2026-01-01T01:00:00Z,15.0,clear');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].power_kw, '12.5');
  assert.equal(rows[0].note, 'ok, normal');

  assert.throws(() => parseCsv(''), { code: 'EMPTY_CSV' });
  assert.throws(() => parseCsv('timestamp,power_kw\n"unclosed,10'), { code: 'MALFORMED_CSV' });
});

test('validateReading catches missing, non-numeric, negative, out-of-range, and stuck sensors', () => {
  assert.equal(validateReading({ ts: 'bad-date', power_kw: 5 }, solarAsset).rejected, true);
  assert.equal(validateReading({ ts: '2026-01-01T00:00:00Z', power_kw: 'abc' }, solarAsset).rejected, true);
  assert.equal(validateReading({ ts: '2026-01-01T00:00:00Z', power_kw: '' }, solarAsset, null).rejected, true);

  const imp = validateReading({ ts: '2026-01-01T01:00:00Z', power_kw: '' }, solarAsset, 18.2);
  assert.equal(imp.record.data_quality, 'imputed');
  assert.equal(imp.record.power_kw, 18.2);
  assert.ok(imp.record.quality_flags.includes('power_missing_imputed'));

  const neg = validateReading({ ts: '2026-01-01T02:00:00Z', power_kw: -5, voltage_v: 600 }, solarAsset);
  assert.equal(neg.record.power_kw, 0);
  assert.equal(neg.record.data_quality, 'suspect');
  assert.ok(neg.record.quality_flags.includes('negative_power_clamped'));
  assert.ok(neg.record.quality_flags.includes('voltage_out_of_range'));

  const stuck = validateReading({ ts: '2026-01-01T05:00:00Z', power_kw: 22.1 }, solarAsset, 22.1, [22.1, 22.1, 22.1, 22.1]);
  assert.ok(stuck.record.quality_flags.includes('stuck_sensor_suspected'));
});

test('ingestTelemetryBatch deduplicates timestamps and tracks full quality report in SQLite', () => {
  const db = openDatabase(':memory:');
  db.prepare(`INSERT INTO assets (id, name, type, site_name, rated_capacity_kw, nominal_voltage_v, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    'PV-TEST-01', 'Test PV', 'solar', 'Lab', 50, 415, new Date().toISOString()
  );
  const report = ingestTelemetryBatch(db, solarAsset, [
    { timestamp: '2026-01-01T06:00:00Z', power_kw: 10 },
    { timestamp: '2026-01-01T06:00:00Z', power_kw: 12 }, // duplicate
    { timestamp: '2026-01-01T07:00:00Z', power_kw: '' }, // imputed
    { timestamp: '2026-01-01T08:00:00Z', power_kw: -3 }, // suspect
    { timestamp: 'not-a-date', power_kw: 5 },              // rejected
  ], { source: 'user_upload', filename: 'sample.csv' });

  assert.equal(report.rowsReceived, 5);
  assert.equal(report.rowsInserted, 3);
  assert.equal(report.rowsDuplicate, 1);
  assert.equal(report.rowsImputed, 1);
  assert.equal(report.rowsSuspect, 1);
  assert.equal(report.rowsRejected, 1);
  db.close();
});

test('detectTimeGaps identifies missing hourly intervals', () => {
  const gaps = detectTimeGaps([
    '2026-01-01T00:00:00Z',
    '2026-01-01T01:00:00Z',
    '2026-01-01T05:00:00Z', // 3 missing hours
  ]);
  assert.equal(gaps.gapCount, 1);
  assert.equal(gaps.totalMissingIntervals, 3);
});
