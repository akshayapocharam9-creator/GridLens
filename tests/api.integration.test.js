import test from 'node:test';
import assert from 'node:assert/strict';
import { createGridLensApp } from '../backend/src/server.js';

test('full HTTP API integration: health, overview, forecast, storage, CSV upload, faults, /ai, weather fallback, path traversal', async () => {
  const app = createGridLensApp({
    env: {
      DB_PATH: ':memory:',
      PORT: '0',
      LOG_LEVEL: 'silent',
      WEATHER_API_ENABLED: 'false',
      OPENAI_API_KEY: '',
    },
    seedHours: 168,
  });

  const { url } = await app.listen(0, '127.0.0.1');

  try {
    // Health
    const healthRes = await fetch(`${url}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.database.assets, 5);
    assert.equal(health.aiAssistant.mode, 'rule_based_offline');

    // Static frontend serving
    const htmlRes = await fetch(`${url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('GridLens'));

    // Path traversal blocked
    const travRes = await fetch(`${url}/..%2fpackage.json`);
    assert.ok(travRes.status === 403 || travRes.status === 404);

    // Overview
    const ovRes = await fetch(`${url}/api/overview?hours=72`);
    assert.equal(ovRes.status, 200);
    const ov = await ovRes.json();
    assert.ok(ov.kpis.totalLoadKwh > 0);
    assert.ok(ov.dataProvenance.includes('simulated_iot'));

    // Weather offline fallback
    const wRes = await fetch(`${url}/api/weather?hours=24`);
    assert.equal(wRes.status, 200);
    const weather = await wRes.json();
    assert.equal(weather.source, 'climatology_fallback');
    assert.equal(weather.hourly.length, 24);

    // Read-only GET /api/benchmarks endpoint: separate tracks, provenance, no raw rows
    const benchRes = await fetch(`${url}/api/benchmarks`);
    assert.equal(benchRes.status, 200);
    const bench = await benchRes.json();
    assert.equal(bench.strictlySeparateSites, true);
    assert.equal(bench.rawDataExposed, false);
    assert.equal(bench.tracks.wind.doi, '10.5281/zenodo.16807551');
    assert.equal(bench.tracks.solar.doi, '10.25984/1846021');
    assert.equal(bench.tracks.wind.weatherOracleDiagnostic.isOracleDiagnostic, true);
    assert.equal(bench.tracks.solar.weatherOracleDiagnostic.isOracleDiagnostic, true);
    assert.equal(bench.tracks.wind.historyOnlyDirect.isOracleDiagnostic, false);
    assert.ok(bench.tracks.solar.historyOnlyDirect.horizons['24h'].allHours.model.intervals.conformalRecent30dVal);

    // Forecast evaluation
    const fcRes = await fetch(`${url}/api/forecast?assetId=PV-NORTH-01&trainRatio=0.75`);
    assert.equal(fcRes.status, 200);
    const fc = await fcRes.json();
    assert.equal(fc.leaderboard.length, 4);
    assert.equal(fc.forwardHorizon.length, 24);
    assert.equal(fc.weatherContext.isActualNwpForecast, false);

    // Invalid forecast asset returns 404
    const badFc = await fetch(`${url}/api/forecast?assetId=NO-SUCH`);
    assert.equal(badFc.status, 404);

    // Storage simulation
    const simRes = await fetch(`${url}/api/storage/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ windowHours: 72, batteryCapacityKwh: 120, maxPowerKw: 40, tariffMode: 'tou' }),
    });
    assert.equal(simRes.status, 200);
    const sim = await simRes.json();
    assert.equal(sim.timeline.length, 72);

    // Invalid JSON returns 400
    const badJson = await fetch(`${url}/api/storage/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid json',
    });
    assert.equal(badJson.status, 400);

    // CSV upload validation
    const csvRes = await fetch(`${url}/api/telemetry/upload-csv`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assetId: 'PV-NORTH-01',
        filename: 'test.csv',
        csv: 'timestamp,power_kw,voltage_v\n2029-01-01T06:00:00Z,12.5,414\n2029-01-01T06:00:00Z,12.5,414\n2029-01-01T07:00:00Z,,415',
      }),
    });
    assert.equal(csvRes.status, 201);
    const csvJson = await csvRes.json();
    assert.equal(csvJson.report.rowsInserted, 2);
    assert.equal(csvJson.report.rowsDuplicate, 1);
    assert.equal(csvJson.report.rowsImputed, 1);

    // Regression: future-dated single-asset CSV upload must not collapse fleet overview or storage window
    const ovAfterCsv = await (await fetch(`${url}/api/overview?hours=72`)).json();
    assert.ok(ovAfterCsv.window.intervals >= 70, `Expected >=70 aligned intervals, got ${ovAfterCsv.window.intervals}`);
    const simAfterCsv = await (await fetch(`${url}/api/storage/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ windowHours: 72, batteryCapacityKwh: 120, maxPowerKw: 40, tariffMode: 'tou' }),
    })).json();
    assert.ok(simAfterCsv.timeline.length >= 70, `Expected >=70 aligned sim intervals, got ${simAfterCsv.timeline.length}`);

    // Empty CSV upload returns 400
    const emptyCsv = await fetch(`${url}/api/telemetry/upload-csv`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assetId: 'PV-NORTH-01', csv: '   ' }),
    });
    assert.equal(emptyCsv.status, 400);

    // Backwards-compatible legacy POST /ai shim + grounded response
    const aiRes = await fetch(`${url}/ai`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Summarize active faults and battery status' }),
    });
    assert.equal(aiRes.status, 200);
    const ai = await aiRes.json();
    assert.equal(ai.mode, 'rule_based_offline');
    assert.ok(ai.reply.length > 20);

    // Faults list & CSV export
    const fltCsv = await fetch(`${url}/api/reports/faults.csv`);
    assert.equal(fltCsv.status, 200);
    assert.ok((await fltCsv.text()).includes('fault_type'));

    // Simulator tick
    const tickRes = await fetch(`${url}/api/simulator/tick`, { method: 'POST' });
    assert.equal(tickRes.status, 201);
    assert.equal((await tickRes.json()).assetsUpdated, 5);

    // CSP header keeps script-src 'self' strict while allowing inline styles for existing chart/bar UI
    const csp = htmlRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("script-src 'self'"));
    assert.ok(!csp.includes("script-src 'self' 'unsafe-inline'"));
    assert.ok(csp.includes("style-src 'self' 'unsafe-inline'"));

    // Oversized payload returns 413 PAYLOAD_TOO_LARGE
    const hugeRes = await fetch(`${url}/api/assistant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'x'.repeat(2.1 * 1024 * 1024) }),
    });
    assert.equal(hugeRes.status, 413);
  } finally {
    await app.close();
  }
});
