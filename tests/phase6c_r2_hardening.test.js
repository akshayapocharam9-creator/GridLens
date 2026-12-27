import test from 'node:test';
import assert from 'node:assert/strict';
import { createGridLensApp } from '../backend/src/server.js';
import { haversineDistanceKm, persistForecastRun } from '../backend/src/services/weatherStore.js';

function makeSnapshots(startMs, endMs, leadHours, { irr = 600, tempC = 25, windMs = 4 } = {}) {
  const out = [];
  for (let t = startMs; t <= endMs; t += 3_600_000) {
    out.push({
      issuedAt: new Date(t - leadHours * 3_600_000).toISOString(),
      validAt: new Date(t).toISOString(),
      irradianceWm2: irr,
      ghiInstantWm2: irr,
      ambientTempC: tempC,
      windSpeedMs: windMs,
    });
  }
  return out;
}

test('haversineDistanceKm computes accurate geodesic distances', () => {
  assert.equal(haversineDistanceKm(17.385, 78.4867, 17.385, 78.4867), 0);
  const oneDegLat = haversineDistanceKm(0, 0, 1, 0);
  assert.ok(Math.abs(oneDegLat - 111.19) < 0.5, `Expected ~111.19 km, got ${oneDegLat}`);
  const hydToArbuckle = haversineDistanceKm(17.385, 78.4867, 38.996306, -122.134111);
  assert.ok(hydToArbuckle > 12000 && hydToArbuckle < 14000, `Unexpected Hyd->Arbuckle dist: ${hydToArbuckle}`);
});

test('Phase 6C-r2 Track B hardening: full/partial/zero coverage, freshness, future-issued, wrong-site, coord mismatch, missing coords, multi-model', async () => {
  const app = createGridLensApp({
    env: { DB_PATH: ':memory:', PORT: '0', LOG_LEVEL: 'silent', WEATHER_API_ENABLED: 'false', OPENAI_API_KEY: '' },
    seedHours: 120,
  });
  const { url } = await app.listen(0, '127.0.0.1');

  const postOpt = async (body) => {
    const res = await fetch(`${url}/api/storage/optimize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return res.json();
  };

  try {
    const maxTs = app.db.prepare('SELECT MAX(ts) AS max_ts FROM telemetry').get().max_ts;
    const endMs = Date.parse(maxTs);
    const startMs = endMs - 23 * 3_600_000;

    // 1. ZERO NWP coverage (empty weather_forecasts)
    const zero = await postOpt({ windowHours: 24, horizonHours: 12 });
    const zwc = zero.rollingForecastMilp.weatherContext;
    assert.equal(zwc.forecastMode, 'causal_seasonal_naive_fallback');
    assert.equal(zwc.nwpCoveredHours, 0);
    assert.equal(zwc.fallbackHours, zwc.totalHorizonHours);
    assert.equal(zwc.nwpCoveragePct, 0);
    assert.equal(zwc.coordValidationStatus, 'no_nwp_rows');

    // 2. WRONG-SITE forecasts (`pvdaq_2107` Arbuckle CA) must never be read by `default_site` or `DEFAULT_SITE`
    persistForecastRun(app.db, {
      siteId: 'pvdaq_2107',
      latitude: 38.996306,
      longitude: -122.134111,
      source: 'archived_nwp_open_meteo_previous_runs',
      model: 'ecmwf_ifs025',
      provenance: 'Arbuckle CA wrong-site test',
      snapshots: makeSnapshots(startMs, endMs, 24),
    });
    const wrongSite = await postOpt({ windowHours: 24, horizonHours: 12, siteId: 'default_site' });
    assert.equal(wrongSite.rollingForecastMilp.weatherContext.forecastMode, 'causal_seasonal_naive_fallback');
    assert.equal(wrongSite.rollingForecastMilp.weatherContext.nwpCoveredHours, 0);
    const caseDiff = await postOpt({ windowHours: 24, horizonHours: 12, siteId: 'DEFAULT_SITE' });
    assert.equal(caseDiff.rollingForecastMilp.weatherContext.forecastMode, 'causal_seasonal_naive_fallback');

    // 3. COORDINATE MISMATCH (same site_id, but coordinates are Arbuckle CA ~12,700 km from Hyderabad!)
    persistForecastRun(app.db, {
      siteId: 'mismatch_site',
      latitude: 38.996306,
      longitude: -122.134111,
      source: 'user_upload_nwp',
      model: 'remote_model',
      provenance: 'Coord mismatch test',
      snapshots: makeSnapshots(startMs, endMs, 24),
    });
    const mismatch = await postOpt({ windowHours: 24, horizonHours: 12, siteId: 'mismatch_site', maxSiteDistanceKm: 50 });
    const mwc = mismatch.rollingForecastMilp.weatherContext;
    assert.equal(mwc.forecastMode, 'causal_seasonal_naive_fallback');
    assert.equal(mwc.nwpCoveredHours, 0);
    assert.equal(mwc.rejectedCoordMismatchCount, mwc.totalHorizonHours);
    assert.equal(mwc.coordValidationStatus, 'mismatch_rejected');
    assert.ok(mwc.maxObservedDistanceKm > 12000);

    // 4. MISSING / UNCONFIGURED site coordinates — does NOT crash, reports limitation honestly
    const unconf = await postOpt({
      windowHours: 24,
      horizonHours: 12,
      siteId: 'mismatch_site',
      siteLatitude: 'none',
      siteLongitude: 'none',
    });
    assert.equal(unconf.rollingForecastMilp.weatherContext.coordValidationStatus, 'unconfigured_site_coords');
    assert.equal(unconf.rollingForecastMilp.weatherContext.forecastMode, 'full_causal_nwp');

    // 5. STALE forecasts (issued 72h before valid_at -> age relative to originMs is 49..72h > maxForecastAgeHours 48!)
    persistForecastRun(app.db, {
      siteId: 'stale_site',
      latitude: 17.385,
      longitude: 78.4867,
      source: 'live_weather_open_meteo',
      model: 'stale_model',
      provenance: 'Stale age test',
      snapshots: makeSnapshots(startMs, endMs, 72),
    });
    const stale = await postOpt({ windowHours: 24, horizonHours: 12, siteId: 'stale_site', maxForecastAgeHours: 48 });
    const swc = stale.rollingForecastMilp.weatherContext;
    assert.equal(swc.forecastMode, 'causal_seasonal_naive_fallback');
    assert.equal(swc.nwpCoveredHours, 0);
    assert.equal(swc.rejectedStaleCount, swc.totalHorizonHours);

    // Relaxing maxForecastAgeHours to 80 accepts the exact same snapshots (proving age is relative to originMs, NOT Date.now()!)
    const staleRelaxed = await postOpt({ windowHours: 24, horizonHours: 12, siteId: 'stale_site', maxForecastAgeHours: 80 });
    assert.equal(staleRelaxed.rollingForecastMilp.weatherContext.forecastMode, 'full_causal_nwp');
    assert.equal(staleRelaxed.rollingForecastMilp.weatherContext.rejectedStaleCount, 0);

    // 6. PARTIAL coverage & FUTURE-ISSUED rejection (1h lead -> only k ∈ {0,1} satisfy issued <= origin)
    persistForecastRun(app.db, {
      siteId: 'partial_site',
      latitude: 17.385,
      longitude: 78.4867,
      source: 'live_weather_open_meteo',
      model: 'short_lead_model',
      provenance: 'Partial 1h-lead test',
      snapshots: makeSnapshots(startMs, endMs, 1),
    });
    const partial = await postOpt({ windowHours: 24, horizonHours: 12, siteId: 'partial_site' });
    const pwc = partial.rollingForecastMilp.weatherContext;
    let expectedCausal = 0;
    for (let t = 0; t < 24; t += 1) expectedCausal += Math.min(2, 24 - t);
    assert.equal(pwc.forecastMode, 'partial_causal_nwp_with_fallback');
    assert.equal(partial.rollingForecastMilp.forecastBasis, 'partial_causal_nwp_with_fallback');
    assert.equal(pwc.nwpCoveredHours, expectedCausal);
    assert.equal(pwc.fallbackHours, pwc.totalHorizonHours - expectedCausal);
    assert.ok(pwc.nwpCoveragePct > 0 && pwc.nwpCoveragePct < 100);
    assert.equal(pwc.coordValidationStatus, 'verified');

    // 7. FULL 100% coverage & MULTIPLE models isolation
    persistForecastRun(app.db, {
      siteId: 'default_site',
      latitude: 17.385,
      longitude: 78.4867,
      source: 'user_upload_nwp',
      model: 'model_a',
      provenance: 'Model A test',
      snapshots: makeSnapshots(startMs, endMs, 24, { irr: 500 }),
    });
    persistForecastRun(app.db, {
      siteId: 'default_site',
      latitude: 17.385,
      longitude: 78.4867,
      source: 'user_upload_nwp',
      model: 'model_b',
      provenance: 'Model B test',
      snapshots: makeSnapshots(startMs, endMs, 24, { irr: 700 }),
    });
    const fullB = await postOpt({ windowHours: 24, horizonHours: 12, siteId: 'default_site', nwpModel: 'model_b' });
    const fwc = fullB.rollingForecastMilp.weatherContext;
    assert.equal(fwc.forecastMode, 'full_causal_nwp');
    assert.equal(fullB.rollingForecastMilp.forecastBasis, 'causal_nwp_weather_forecasts_plus_naive_load');
    assert.equal(fwc.nwpCoveragePct, 100);
    assert.equal(fwc.nwpCoveredHours, fwc.totalHorizonHours);
    assert.equal(fwc.fallbackHours, 0);
    assert.deepEqual(fwc.models, ['model_b']);
    assert.ok(fwc.issuedAtTimestamps.length > 0);
    assert.equal(fwc.coordValidationStatus, 'verified');
    assert.equal(fullB.rollingForecastMilp.solverFailures, 0);
    assert.equal(fullB.rollingForecastMilp.validationViolations, 0);
  } finally {
    await app.close();
  }
});
