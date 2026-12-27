import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createGridLensApp } from '../backend/src/server.js';
import { evaluateNwpSolarExperiment } from '../backend/src/services/nwpBenchmark.js';
import { persistForecastRun } from '../backend/src/services/weatherStore.js';

function loadSimpleCsv(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/);
  const headers = lines[0].split(',');
  return lines.slice(1).map((line) => {
    const vals = line.split(',');
    const obj = {};
    headers.forEach((h, i) => { obj[h] = vals[i] ?? ''; });
    return obj;
  });
}

function toOptNum(v) {
  if (v === '' || v === null || v === undefined) return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

test('nwpBenchmark returnSeries flag is backward-compatible and strictly causal', () => {
  const pvRows = loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_hourly.csv'))
    .map((r) => ({
      tsMs: Date.parse(r.ts),
      powerKw: toOptNum(r.power_kw),
      isComplete: r.is_complete_hour === '1',
      irradianceWm2: r.has_irradiance === '1' ? toOptNum(r.poa_irradiance_wm2) : NaN,
      ambientTempC: toOptNum(r.ambient_temp_c),
    }))
    .filter((r) => r.tsMs >= Date.parse('2024-03-07T00:00:00Z'));

  const nwpRows = loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv'))
    .filter((r) => r.model === 'ecmwf_ifs025')
    .map((r) => ({
      siteId: r.site_id,
      model: r.model,
      source: r.source,
      issuedMs: Date.parse(r.issued_at),
      validMs: Date.parse(r.valid_at),
      leadHours: toOptNum(r.lead_hours),
      ghiWm2: toOptNum(r.ghi_wm2),
      ghiInstantWm2: toOptNum(r.ghi_instant_wm2),
      dniWm2: toOptNum(r.dni_wm2),
      dhiWm2: toOptNum(r.dhi_wm2),
      ambientTempC: toOptNum(r.ambient_temp_c),
      cloudCoverPct: toOptNum(r.cloud_cover_pct),
      windSpeed10mMs: toOptNum(r.wind_speed_10m_ms),
    }));

  const summaryOnly = evaluateNwpSolarExperiment({ pvRows, nwpRows, nwpModelName: 'ecmwf_ifs025' });
  assert.equal('testSeries' in summaryOnly, false);

  const withSeries = evaluateNwpSolarExperiment({ pvRows, nwpRows, nwpModelName: 'ecmwf_ifs025', returnSeries: true });
  assert.equal(withSeries.testSeries.length, withSeries.tracks.archivedNwpPlusLags.samples);
  for (const row of withSeries.testSeries) {
    assert.ok(Date.parse(row.nwpIssuedAtIso) <= row.originMs, `Future NWP leak at ${row.validAtIso}`);
    assert.ok(Number.isFinite(row.archivedNwpPlusLagsKw) && row.archivedNwpPlusLagsKw >= 0);
  }
});

test('POST /api/storage/optimize enforces strict site separation and causal NWP lookup', async () => {
  const app = createGridLensApp({
    env: { DB_PATH: ':memory:', PORT: '0', LOG_LEVEL: 'silent', WEATHER_API_ENABLED: 'false', OPENAI_API_KEY: '' },
    seedHours: 120,
  });
  const { url } = await app.listen(0, '127.0.0.1');
  try {
    // Determine actual evaluation window timestamps from seeded DB
    const maxTs = app.db.prepare('SELECT MAX(ts) AS max_ts FROM telemetry').get().max_ts;
    const endMs = Date.parse(maxTs);
    const startMs = endMs - 23 * 3_600_000;

    // 1. Seed NWP under DIFFERENT site (`pvdaq_2107`) — default_site MUST NOT read it!
    const otherSiteSnaps = [];
    for (let t = startMs; t <= endMs; t += 3_600_000) {
      otherSiteSnaps.push({
        issuedAt: new Date(t - 24 * 3_600_000).toISOString(),
        validAt: new Date(t).toISOString(),
        irradianceWm2: 650,
        ghiInstantWm2: 650,
        ambientTempC: 25,
        windSpeedMs: 5,
      });
    }
    persistForecastRun(app.db, {
      siteId: 'pvdaq_2107',
      latitude: 38.996306,
      longitude: -122.134111,
      source: 'archived_nwp_open_meteo_previous_runs',
      model: 'ecmwf_ifs025',
      provenance: 'Arbuckle CA site test',
      snapshots: otherSiteSnaps,
    });

    const optDefault = await (await fetch(`${url}/api/storage/optimize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ windowHours: 24, horizonHours: 12 }),
    })).json();
    assert.equal(optDefault.rollingForecastMilp.weatherContext.usedCausalNwp, false);
    assert.equal(optDefault.rollingForecastMilp.forecastBasis, 'causal_24h_seasonal_naive_no_future_leakage');

    // 2. Seed causally valid NWP under `default_site` — MUST activate weather-informed forecast!
    persistForecastRun(app.db, {
      siteId: 'default_site',
      latitude: 17.385,
      longitude: 78.4867,
      source: 'user_upload_nwp',
      model: 'test_nwp_model',
      provenance: 'Unit test causal NWP snapshot',
      snapshots: otherSiteSnaps,
    });

    const optCausal = await (await fetch(`${url}/api/storage/optimize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ windowHours: 24, horizonHours: 12, siteId: 'default_site', nwpModel: 'test_nwp_model' }),
    })).json();
    assert.equal(optCausal.rollingForecastMilp.weatherContext.usedCausalNwp, true);
    assert.equal(optCausal.rollingForecastMilp.forecastBasis, 'causal_nwp_weather_forecasts_plus_naive_load');
    assert.ok(optCausal.rollingForecastMilp.weatherContext.nwpCoveragePct > 90);
    assert.deepEqual(optCausal.rollingForecastMilp.weatherContext.models, ['test_nwp_model']);
    assert.equal(optCausal.rollingForecastMilp.solverFailures, 0);
    assert.equal(optCausal.rollingForecastMilp.validationViolations, 0);
  } finally {
    await app.close();
  }
});

test('Phase 6C-r1 Track A pure real-data PVDAQ 2107 dispatch results obey contiguous causality and validity invariants', () => {
  const resultsPath = path.resolve('data/benchmarks/phase6c_nwp_dispatch_results.json');
  assert.ok(fs.existsSync(resultsPath), 'Missing phase6c_nwp_dispatch_results.json');
  const res = JSON.parse(fs.readFileSync(resultsPath, 'utf8'));
  assert.equal(res.phase, '6C-r1');
  assert.equal(res.schemaVersion, '2.0.0');
  assert.equal(res.site.loadKwEverywhere, 0);
  assert.equal(res.site.noSyntheticLoadUsed, true);
  assert.equal(res.baselineNoStorage.loadKw, 0);

  // Strict contiguous 1,154h UTC timeline & zero causal-leak assertions
  const ti = res.timelineIntegrity;
  assert.equal(ti.strictlyContiguousHourlyUtc, true);
  assert.equal(ti.testHours, 1154);
  assert.equal(ti.gapCount, 0);
  assert.equal(ti.duplicateTimestamps, 0);
  assert.equal(ti.meterCompleteHoursInTest, 1154);
  assert.equal(ti.auxiliaryPoaPresentHours + ti.auxiliaryPoaMissingHoursPreserved, 1154);
  assert.equal(ti.hardCausalAssertions.causalViolations, 0);
  assert.equal(ti.hardCausalAssertions.outOfHorizonEntries, 0);
  assert.equal(ti.hardCausalAssertions.duplicateTargets, 0);
  assert.equal(ti.hardCausalAssertions.nwpFallbacksToNaive.gfs_seamless, 0);
  assert.equal(ti.hardCausalAssertions.nwpFallbacksToNaive.icon_seamless, 0);
  assert.equal(ti.hardCausalAssertions.nwpFallbacksToNaive.ecmwf_ifs025, 0);
  assert.ok(ti.hardCausalAssertions.totalHorizonEntriesChecked >= 160000);

  const oracles = res.strategies.filter((s) => s.isOracleDiagnostic);
  const ops = res.strategies.filter((s) => !s.isOracleDiagnostic);
  assert.equal(oracles.length, 1);
  assert.ok(ops.length >= 5);
  for (const s of res.strategies) {
    assert.equal(s.valid, true, `Strategy ${s.strategyId} failed validation`);
    assert.equal(s.endSocPct, 50, `Strategy ${s.strategyId} deviated from 50% terminal SoC`);
  }
  const oracleUsd = oracles[0].netValueUsd;
  for (const s of ops) {
    assert.ok(oracleUsd >= s.netValueUsd - 0.05, `Operational ${s.strategyId} (${s.netValueUsd}) beat oracle (${oracleUsd})`);
  }
});
