import test from 'node:test';
import assert from 'node:assert/strict';
import { computeSolarElevationDeg, evaluateRealDatasetBenchmark } from '../backend/src/services/benchmarkForecast.js';

function makeSyntheticSeries(hours = 600) {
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
      isComplete: h !== 300,
      isStopHour: h >= 520 && h <= 525,
      irradianceWm2: h === 350 ? NaN : irr,
      ambientTempC: 25 + 5 * Math.sin(((hr - 8) * Math.PI) / 12),
    });
  }
  return rows;
}

test('computeSolarElevationDeg distinguishes solar noon from midnight deterministically', () => {
  const noonPdt = Date.UTC(2024, 5, 21, 20, 0, 0); // ~13:00 PDT in Arbuckle, CA
  const nightPdt = Date.UTC(2024, 5, 21, 8, 0, 0); // ~01:00 PDT in Arbuckle, CA
  assert.ok(computeSolarElevationDeg(noonPdt, 38.9963, -122.1341) > 65);
  assert.ok(computeSolarElevationDeg(nightPdt, 38.9963, -122.1341) < -15);
});

test('benchmarkForecast enforces purged splits (zero boundary target overlap), direct vs recursive separation, and conformal intervals', () => {
  const rows = makeSyntheticSeries(960);
  const res = evaluateRealDatasetBenchmark({
    rows,
    assetType: 'solar',
    ratedCapacityKw: 100,
    horizons: [1, 6, 24],
    excludeStopInFaultFree: true,
    siteCoords: { latitude: 38.996306, longitude: -122.134111 },
    applySolarNightClamp: true,
  });

  // Strict purged boundary check: NO validation target crosses vEnd, NO test origin precedes/equals vEnd
  const vEndMs = Date.parse(res.boundaries.vEndIso);
  assert.ok(Date.parse(res.periods.train.to) < Date.parse(res.periods.validation.from));
  assert.ok(Date.parse(res.periods.validation.to) <= vEndMs);
  assert.ok(Date.parse(res.periods.test.from) > vEndMs);

  for (const hKey of ['1h', '6h', '24h']) {
    const d = res.historyOnlyDirect.horizons[hKey];
    const r = res.historyOnlyRecursive.horizons[hKey];
    assert.ok(d && r, `Missing horizon ${hKey}`);
    assert.ok(Date.parse(d.maxValTargetIso) <= vEndMs, `Validation target leaked past vEnd at ${hKey}`);
    assert.ok(Date.parse(d.minTestOriginIso) > vEndMs, `Test origin did not start strictly after vEnd at ${hKey}`);
    assert.ok(d.allHours.samples > 10);
    assert.ok(r.allHours.samples > 10);

    const iv = d.allHours.model.intervals;
    for (const key of ['asymmetricQuantileFullVal', 'conformalFullVal', 'conformalRecent30dVal']) {
      assert.ok(iv[key].picpPct >= 0 && iv[key].picpPct <= 100);
      assert.ok(iv[key].meanWidthKw >= 0);
      assert.ok(iv[key].calibrationSamples > 0);
    }
  }

  assert.equal(res.solarNightClampApplied, true);
  assert.equal(res.dataQualityStats.skippedIncompleteHours, 1);
  assert.equal(res.dataQualityStats.skippedMissingWeatherForOracle, 1);
  assert.equal(res.historyOnlyDirect.isOracleDiagnostic, false);
  assert.equal(res.historyOnlyRecursive.isOracleDiagnostic, false);
  assert.equal(res.weatherOracleDiagnostic.isOracleDiagnostic, true);
  assert.ok(res.weatherOracleDiagnostic.warning.includes('NOT AN OPERATIONAL FORECAST'));
});
