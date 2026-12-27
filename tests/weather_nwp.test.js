import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../backend/src/db/database.js';
import { applySchema } from '../backend/src/db/schema.js';
import { createLogger } from '../backend/src/logger.js';
import { createWeatherService } from '../backend/src/services/weather.js';
import {
  getCausalForecast,
  listForecastRuns,
  persistForecastRun,
  queryForecastSnapshots,
} from '../backend/src/services/weatherStore.js';
import { createGridLensApp } from '../backend/src/server.js';

test('Phase 6A additive schema migration is idempotent and preserves existing tables', () => {
  const db = openDatabase(':memory:');
  try {
    applySchema(db);
    applySchema(db);
    const mig = db.prepare('SELECT version, name FROM schema_migrations WHERE version = 2').get();
    assert.equal(mig.version, 2);
    assert.equal(mig.name, 'phase6a_weather_forecasts');

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    for (const expected of ['assets', 'telemetry', 'faults', 'ingestion_runs', 'settings', 'assistant_messages', 'weather_forecasts']) {
      assert.ok(tables.includes(expected), `Missing table ${expected}`);
    }
  } finally {
    db.close();
  }
});

test('weatherStore persists immutable versioned runs, enforces causality, and stores missing values as NULL', () => {
  const db = openDatabase(':memory:');
  try {
    // Must refuse to store climatology as NWP
    assert.throws(() => persistForecastRun(db, {
      siteId: 'pvdaq_2107',
      latitude: 38.996306,
      longitude: -122.134111,
      source: 'climatology_fallback',
      model: 'synthetic',
      provenance: 'test',
      snapshots: [],
    }), /climatology/i);

    const validAt = '2024-06-15T20:00:00.000Z';
    const run1 = persistForecastRun(db, {
      siteId: 'pvdaq_2107',
      latitude: 38.996306,
      longitude: -122.134111,
      source: 'archived_nwp_open_meteo_previous_runs',
      model: 'gfs_seamless',
      provenance: 'Open-Meteo Previous Runs API (CC BY 4.0)',
      retrievedAt: '2026-12-27T11:00:00.000Z',
      snapshots: [
        {
          issuedAt: '2024-06-14T20:00:00.000Z',
          validAt,
          irradianceWm2: 1013,
          dniWm2: 937.4,
          ambientTempC: null, // missing must remain NULL
          cloudCoverPct: 1,
          windSpeedMs: 4.11,
        },
        // Invalid: issued after valid time -> rejected
        {
          issuedAt: '2024-06-16T00:00:00.000Z',
          validAt,
          irradianceWm2: 900,
        },
        // Invalid: malformed timestamp -> rejected
        {
          issuedAt: 'not-a-date',
          validAt,
          irradianceWm2: 900,
        },
        // Out-of-range irradiance stored as NULL rather than silently coerced to 0
        {
          issuedAt: '2024-06-14T18:00:00.000Z',
          validAt: '2024-06-15T21:00:00.000Z',
          irradianceWm2: 5000,
          ambientTempC: 28.5,
        },
      ],
    });
    assert.equal(run1.inserted, 2);
    assert.equal(run1.rejected, 2);

    // Re-inserting identical (site, model, issued_at, valid_at) must NOT overwrite original value
    const dupRun = persistForecastRun(db, {
      siteId: 'pvdaq_2107',
      latitude: 38.996306,
      longitude: -122.134111,
      source: 'archived_nwp_open_meteo_previous_runs',
      model: 'gfs_seamless',
      provenance: 'Open-Meteo Previous Runs API (CC BY 4.0)',
      snapshots: [{ issuedAt: '2024-06-14T20:00:00.000Z', validAt, irradianceWm2: 111 }],
    });
    assert.equal(dupRun.inserted, 0);
    assert.equal(dupRun.skippedDuplicate, 1);

    // Newer run for the SAME validAt must persist separately (append-only!)
    const run2 = persistForecastRun(db, {
      siteId: 'pvdaq_2107',
      latitude: 38.996306,
      longitude: -122.134111,
      source: 'archived_nwp_open_meteo_previous_runs',
      model: 'gfs_seamless',
      provenance: 'Open-Meteo Previous Runs API (CC BY 4.0)',
      snapshots: [{ issuedAt: '2024-06-15T08:00:00.000Z', validAt, irradianceWm2: 995 }],
    });
    assert.equal(run2.inserted, 1);

    const snaps = queryForecastSnapshots(db, { siteId: 'pvdaq_2107', model: 'gfs_seamless' });
    assert.equal(snaps.length, 3);

    const origSnap = snaps.find((s) => s.issuedAt === '2024-06-14T20:00:00.000Z');
    assert.equal(origSnap.irradianceWm2, 1013);
    assert.equal(origSnap.ambientTempC, null); // preserved NULL, never replaced with 25
    assert.equal(origSnap.leadHours, 24);

    const oorSnap = snaps.find((s) => s.validAt === '2024-06-15T21:00:00.000Z');
    assert.equal(oorSnap.irradianceWm2, null); // 5000 W/m2 nulled out, not clamped to 0

    // Strictly causal lookup must return run1 when maxIssuedAt is 2024-06-15T00:00Z, never run2
    const causalEarly = getCausalForecast(db, {
      siteId: 'pvdaq_2107',
      validAt,
      model: 'gfs_seamless',
      maxIssuedAt: '2024-06-15T00:00:00.000Z',
    });
    assert.equal(causalEarly.issuedAt, '2024-06-14T20:00:00.000Z');
    assert.equal(causalEarly.irradianceWm2, 1013);

    const causalLater = getCausalForecast(db, {
      siteId: 'pvdaq_2107',
      validAt,
      model: 'gfs_seamless',
      maxIssuedAt: '2024-06-15T12:00:00.000Z',
    });
    assert.equal(causalLater.issuedAt, '2024-06-15T08:00:00.000Z');
    assert.equal(causalLater.irradianceWm2, 995);

    const runs = listForecastRuns(db, { siteId: 'pvdaq_2107' });
    assert.equal(runs.length, 3);
  } finally {
    db.close();
  }
});

test('weatherService handles timeouts, malformed schemas, and offline fallback without polluting weather_forecasts', async () => {
  const logger = createLogger('silent');
  const baseConfig = {
    weatherApiEnabled: true,
    weatherCacheTtlMs: 60_000,
    site: { name: 'Test Site', latitude: 38.9963, longitude: -122.1341 },
  };

  for (const [label, mockFetch] of [
    ['timeout', async () => { throw new DOMException('aborted', 'TimeoutError'); }],
    ['http_500', async () => new Response('fail', { status: 500 })],
    ['malformed_json', async () => new Response(JSON.stringify({ hourly: { time: [] } }), { status: 200 })],
    ['all_null_values', async () => {
      const future = new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 16);
      return new Response(JSON.stringify({
        hourly: { time: [future], shortwave_radiation: [null], temperature_2m: [null], wind_speed_10m: [null] },
      }), { status: 200 });
    }],
  ]) {
    const db = openDatabase(':memory:');
    try {
      const svc = createWeatherService({ config: baseConfig, logger, db, fetchImpl: mockFetch });
      const res = await svc.getWeather({ hours: 12 });
      assert.equal(res.source, 'climatology_fallback', `${label} must fall back to climatology`);
      assert.equal(res.isActualNwpForecast, false, `${label} must NOT claim NWP`);
      const count = db.prepare('SELECT COUNT(*) AS cnt FROM weather_forecasts').get().cnt;
      assert.equal(count, 0, `${label} must NOT persist climatology into weather_forecasts`);
    } finally {
      db.close();
    }
  }
});

test('weatherService persists valid live Open-Meteo response and GET /api/weather/runs exposes metadata only', async () => {
  const nowH = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const times = Array.from({ length: 6 }, (_, i) => new Date(nowH + (i + 1) * 3_600_000).toISOString().slice(0, 16));
  const mockFetch = async () => new Response(JSON.stringify({
    hourly: {
      time: times,
      shortwave_radiation: [100, null, 300, 400, 350, 200],
      shortwave_radiation_instant: [120, null, 320, 410, 340, 180],
      direct_normal_irradiance: [200, null, 500, 600, 520, 300],
      diffuse_radiation: [40, null, 80, 90, 85, 60],
      temperature_2m: [22, 23, 24, 25, 25, 24],
      wind_speed_10m: [3, 3.2, 3.5, 4, 3.8, 3.4],
      cloud_cover: [10, 15, 5, 0, 5, 10],
    },
  }), { status: 200 });

  const app = createGridLensApp({
    env: {
      DB_PATH: ':memory:',
      PORT: '0',
      LOG_LEVEL: 'silent',
      WEATHER_API_ENABLED: 'true',
      OPENAI_API_KEY: '',
    },
    seedHours: 168,
    fetchImpl: mockFetch,
  });

  const { url } = await app.listen(0, '127.0.0.1');
  try {
    const wRes = await fetch(`${url}/api/weather?hours=6`);
    assert.equal(wRes.status, 200);
    const w = await wRes.json();
    assert.equal(w.source, 'live_weather_open_meteo');
    assert.equal(w.isActualNwpForecast, true);
    assert.equal(w.hourly[1].irradianceWm2, null); // missing GHI kept null, not coerced to 0

    const runsRes = await fetch(`${url}/api/weather/runs`);
    assert.equal(runsRes.status, 200);
    const { runs } = await runsRes.json();
    assert.equal(runs.length, 1);
    assert.equal(runs[0].source, 'live_weather_open_meteo');
    assert.equal(runs[0].rowCount, 6);
    assert.equal(runs[0].ghiNonNullCount, 5);

    // Verify /api/forecast handles null irradiance gracefully (does not turn into 0 physicsRefKw)
    const fcRes = await fetch(`${url}/api/forecast?assetId=PV-NORTH-01&trainRatio=0.75`);
    assert.equal(fcRes.status, 200);
    const fc = await fcRes.json();
    assert.equal(fc.weatherContext.isActualNwpForecast, true);
    assert.equal(fc.forwardHorizon[1].irradianceWm2, null);
    assert.equal(fc.forwardHorizon[1].physicsRefKw, null);
  } finally {
    await app.close();
  }
});

test('derived PVDAQ 2107 archived NWP CSV obeys strict causality and benchmark JSON tracks match identically', () => {
  const nwpCsvPath = path.resolve('data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv');
  const resultsPath = path.resolve('data/benchmarks/nwp_benchmark_results.json');
  const manifestPath = path.resolve('data/benchmarks/pvdaq_2107_2024_nwp_manifest.json');

  assert.ok(fs.existsSync(nwpCsvPath));
  assert.ok(fs.existsSync(resultsPath));
  assert.ok(fs.existsSync(manifestPath));

  const lines = fs.readFileSync(nwpCsvPath, 'utf8').trim().split(/\r?\n/);
  const headers = lines[0].split(',');
  const iIssued = headers.indexOf('issued_at');
  const iValid = headers.indexOf('valid_at');
  const iLead = headers.indexOf('lead_hours');
  const iModel = headers.indexOf('model');

  const counts = {};
  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].split(',');
    const issuedMs = Date.parse(cols[iIssued]);
    const validMs = Date.parse(cols[iValid]);
    const leadH = Number(cols[iLead]);
    assert.ok(Number.isFinite(issuedMs) && Number.isFinite(validMs), `Invalid timestamps at row ${i}`);
    assert.ok(issuedMs < validMs, `Causal violation at row ${i}: issued_at >= valid_at`);
    assert.equal(leadH, 24);
    assert.equal((validMs - issuedMs) / 3_600_000, 24);
    counts[cols[iModel]] = (counts[cols[iModel]] || 0) + 1;
  }
  assert.ok(counts.gfs_seamless >= 6900);
  assert.ok(counts.icon_seamless >= 6900);
  assert.ok(counts.ecmwf_ifs025 >= 6500);

  const res = JSON.parse(fs.readFileSync(resultsPath, 'utf8'));
  assert.equal(res.phase, '6A');
  assert.equal(res.weatherSource.dataLicense, 'CC-BY-4.0');

  for (const exp of [
    res.primaryExperiment,
    res.secondaryModelComparisons.icon_seamless_strict,
    res.secondaryModelComparisons.ecmwf_ifs025_strict,
    res.controlledCommonWindowComparison.gfs_seamless,
    res.controlledCommonWindowComparison.icon_seamless,
    res.controlledCommonWindowComparison.ecmwf_ifs025,
  ]) {
    assert.equal(exp.identicalTestTimestampsVerified, true);
    const { historyOnly, archivedNwpPlusLags, archivedNwpOnly, weatherOracleDiagnostic } = exp.tracks;
    assert.equal(historyOnly.samples, archivedNwpPlusLags.samples);
    assert.equal(historyOnly.samples, archivedNwpOnly.samples);
    assert.equal(historyOnly.samples, weatherOracleDiagnostic.samples);
    assert.equal(historyOnly.isOracleDiagnostic, false);
    assert.equal(archivedNwpPlusLags.isOracleDiagnostic, false);
    assert.equal(archivedNwpOnly.isOracleDiagnostic, false);
    assert.equal(weatherOracleDiagnostic.isOracleDiagnostic, true);
  }

  // Controlled common window must share exact test sample count and test period across all 3 models
  const c = res.controlledCommonWindowComparison;
  assert.equal(c.gfs_seamless.periods.test.samples, c.icon_seamless.periods.test.samples);
  assert.equal(c.gfs_seamless.periods.test.samples, c.ecmwf_ifs025.periods.test.samples);
  assert.equal(c.gfs_seamless.periods.test.from, c.ecmwf_ifs025.periods.test.from);
  assert.equal(c.gfs_seamless.periods.test.to, c.ecmwf_ifs025.periods.test.to);
});
