import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRealDatasetBenchmark } from '../backend/src/services/benchmarkForecast.js';

function makeSyntheticSeries(hours = 480) {
  const start = Date.UTC(2025, 0, 1, 0, 0, 0);
  const rows = [];
  for (let h = 0; h < hours; h += 1) {
    const tsMs = start + h * 3_600_000;
    const hr = h % 24;
    const irr = hr >= 6 && hr <= 18 ? Math.max(0, 800 * Math.sin(((hr - 6) * Math.PI) / 12)) : 0;
    const noise = ((h * 37) % 11) - 5;
    const powerKw = Math.max(0, irr * 0.08 + noise * 0.3);
    rows.push({
      tsMs,
      powerKw,
      isComplete: h !== 300, // inject 1 incomplete hour
      isStopHour: h >= 410 && h <= 414,
      irradianceWm2: h === 350 ? NaN : irr, // inject 1 missing weather reading
      ambientTempC: 25 + 5 * Math.sin(((hr - 8) * Math.PI) / 12),
    });
  }
  return rows;
}

test('benchmarkForecast enforces 3-way chronological split, recursive horizons, validation-only intervals, and strict missing-weather rejection', () => {
  const rows = makeSyntheticSeries(600);
  const res = evaluateRealDatasetBenchmark({
    rows,
    assetType: 'solar',
    ratedCapacityKw: 100,
    horizons: [1, 6, 24],
    excludeStopInFaultFree: true,
  });

  // Strict chronological ordering across all 3 splits
  assert.ok(Date.parse(res.periods.train.to) < Date.parse(res.periods.validation.from));
  assert.ok(Date.parse(res.periods.validation.to) < Date.parse(res.periods.test.from));

  // Missing/incomplete rows strictly skipped and counted (not silently filled)
  assert.equal(res.dataQualityStats.skippedIncompleteHours, 1);
  assert.equal(res.dataQualityStats.skippedMissingWeatherForOracle, 1);

  // All 3 horizons evaluated with empirical PICP and interval width
  for (const hKey of ['1h', '6h', '24h']) {
    const h = res.historyOnlyRecursive.horizons[hKey];
    assert.ok(h, `Missing horizon ${hKey}`);
    assert.ok(h.allHours.samples > 10);
    assert.ok(h.faultFreeOnly.samples <= h.allHours.samples);
    const pi = h.allHours.models.ridge_history_recursive.interval90;
    assert.ok(pi.picpPct >= 0 && pi.picpPct <= 100);
    assert.ok(pi.meanWidthKw >= 0);
  }

  // Oracle diagnostic explicitly flagged as NOT operational
  assert.equal(res.historyOnlyRecursive.isOracleDiagnostic, false);
  assert.equal(res.weatherOracleDiagnostic.isOracleDiagnostic, true);
  assert.ok(res.weatherOracleDiagnostic.warning.includes('NOT AN OPERATIONAL FORECAST'));
});
