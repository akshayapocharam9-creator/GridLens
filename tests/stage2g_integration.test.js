import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGridLensApp } from '../backend/src/server.js';
import { evaluateAdaptationEligibility } from '../backend/src/services/reliabilityShadow.js';

test('Stage 2G end-to-end: advisory reliability, drift persistence, shadow matrix, explanation, security & operational boundaries', async () => {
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
    // 1. Operational boundaries & fleet overview
    const ovRes = await fetch(`${url}/api/reliability/overview`);
    assert.equal(ovRes.status, 200);
    const ovText = await ovRes.text();
    assert.ok(!ovText.includes('OneDrive') && !ovText.includes('C:\\'), 'Must not leak internal filesystem paths');
    const ov = JSON.parse(ovText);
    assert.equal(ov.operationalBoundaries.operationalFallback, 'seasonal_naive_24h');
    assert.equal(ov.operationalBoundaries.advisoryOnly, true);
    assert.equal(ov.operationalBoundaries.autoPromoteEnabled, false);
    assert.equal(ov.operationalBoundaries.canModifyDispatch, false);
    assert.equal(ov.operationalBoundaries.physicalControlEnabled, false);
    assert.equal(ov.fleetStatus.length, 5);

    // 2 & 3. Real-world PVDAQ 2107 & 9068 research benchmarks cleanly summarized (no raw rows)
    assert.equal(ov.researchBenchmarks.available, true);
    assert.equal(ov.researchBenchmarks.rawDataExposed, false);
    assert.equal(ov.researchBenchmarks.strictlySeparateSites, true);
    const d2107 = ov.researchBenchmarks.driftComparison.find((d) => d.siteId === 'pvdaq_2107_gfs');
    const d9068 = ov.researchBenchmarks.driftComparison.find((d) => d.siteId === 'pvdaq_9068_gfs');
    assert.equal(d2107.legacyRawKwAlarms, 135);
    assert.equal(d9068.legacyRawKwAlarms, 2243);
    assert.equal(d9068.stdBaselinePhEpisodes, 10);
    assert.equal(ov.researchBenchmarks.calibrationMatrix.length, 8);

    // 4. Scale-invariant drift monitor + persistence deduplication
    const dr1 = await (await fetch(`${url}/api/reliability/drift?assetId=PV-NORTH-01&normalization=standardized_baseline&persist=1`)).json();
    assert.equal(dr1.advisoryOnly, true);
    assert.equal(dr1.canModifyDispatch, false);
    assert.ok(dr1.persistedRunId > 0);
    const dr2 = await (await fetch(`${url}/api/reliability/drift?assetId=PV-NORTH-01&normalization=standardized_baseline&persist=1`)).json();
    assert.equal(dr2.persistedRunId, dr1.persistedRunId, 'Idempotent persistence must avoid duplicate runs for same windowEndTs');

    // History returns persisted snapshot
    const hist = await (await fetch(`${url}/api/reliability/drift/history?assetId=PV-NORTH-01`)).json();
    assert.equal(hist.runs.length, 1);

    // 5. Missing/invalid/suspect telemetry + distribution shift injection on PV-NORTH-01
    const baseMs = Date.parse(dr1.window.monitoredTo) + 3_600_000;
    const anomRecords = [];
    for (let i = 0; i < 60; i += 1) {
      const ts = new Date(baseMs + i * 3_600_000).toISOString();
      if (i % 10 === 0) {
        anomRecords.push({ timestamp: ts, power_kw: null, expected_power_kw: 40, voltage_v: 415 });
      } else if (i === 5) {
        anomRecords.push({ timestamp: ts, power_kw: -999, voltage_v: 415 }); // invalid negative
      } else {
        // Large underperformance shift (expected 45 vs actual 5)
        anomRecords.push({ timestamp: ts, power_kw: 5, expected_power_kw: 45, irradiance_wm2: 750, ambient_temp_c: 32, voltage_v: 415 });
      }
    }
    const ingRes = await fetch(`${url}/api/telemetry/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assetId: 'PV-NORTH-01', source: 'live_iot', records: anomRecords }),
    });
    assert.equal(ingRes.status, 201);
    await ingRes.body?.cancel();

    const drShift = await (await fetch(`${url}/api/reliability/drift?assetId=PV-NORTH-01&normalization=standardized_baseline&windowHours=60&baselineHours=96`)).json();
    assert.ok(drShift.predictionErrorDrift.status === 'confirmed_drift' || drShift.predictionErrorDrift.status === 'warning', `Expected drift alert, got ${drShift.predictionErrorDrift.status}`);
    assert.ok(drShift.dataQuality.warnings.length >= 1, 'Expected data-quality warning after anomalies/missing rows');

    // 6. Shadow layer: operational fallback, demo Ridge, ACI coverage honesty, & adaptation gate
    const shRes = await fetch(`${url}/api/reliability/shadow?assetId=PV-NORTH-01&persist=1`);
    assert.equal(shRes.status, 200);
    const sh = await shRes.json();
    assert.equal(sh.operationalFallback, 'seasonal_naive_24h');
    assert.equal(sh.shadowModeOnly, true);
    assert.ok(sh.models.some((m) => m.modelId === 'seasonal_naive_24h' && m.isOperational && !m.isExperimental));
    assert.ok(sh.models.some((m) => m.modelId === 'aci_336h_g0_02' && m.isExperimental && !m.isOperational && !m.autoPromoted));
    assert.ok(sh.shadowCalibration.revealLagHours === 24);
    assert.equal(sh.adaptationEligibility.eligible, false, 'Short single-season demo history must be rejected for adaptation');

    // 7. Battery asset forecast service failure degrades gracefully (200 JSON, no crash)
    const battSh = await fetch(`${url}/api/reliability/shadow?assetId=BESS-MAIN-01`);
    assert.equal(battSh.status, 200);
    const battJson = await battSh.json();
    assert.equal(battJson.shadowModeOnly, true);

    // 8. Decision explanation enforces 4-layer epistemic separation
    const exRes = await fetch(`${url}/api/reliability/explain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelUsed: 'seasonal_naive_24h',
        batterySocPct: 55,
        forecastGenKw: 120,
        forecastLoadKw: 40,
        decisionKw: -25,
        exportCapKw: 100,
        aciRadiusKw: 15,
      }),
    });
    assert.equal(exRes.status, 200);
    const ex = await exRes.json();
    assert.equal(ex.physicalControlCommandIssued, false);
    assert.ok(ex.explanationLayers.measuredObservations);
    assert.ok(ex.explanationLayers.forecasts);
    assert.ok(ex.explanationLayers.simulations);
    assert.ok(ex.explanationLayers.economicAssumptions);
    assert.equal(ex.explanationLayers.simulations.exportCapExceeded, true);
    assert.ok(ex.explanationLayers.simulations.expectedCurtailmentKw > 0);
    assert.ok(ex.explanationLayers.economicAssumptions.disclaimer.includes('NOT') || ex.explanationLayers.economicAssumptions.disclaimer.includes('Do NOT'));

    // 9. Parameter validation & SQL injection safety (drain every response body!)
    for (const [reqUrl, init, expectedStatus] of [
      [`${url}/api/reliability/drift?assetId=NO-SUCH`, undefined, 404],
      [`${url}/api/reliability/drift?assetId=PV-NORTH-01&normalization=raw_kw`, undefined, 400],
      [`${url}/api/reliability/drift?assetId=${encodeURIComponent("' OR 1=1 --")}`, undefined, 404],
      [`${url}/api/reliability/explain`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ batterySocPct: 250 }) }, 400],
    ]) {
      const r = await fetch(reqUrl, init);
      assert.equal(r.status, expectedStatus, `${reqUrl} expected HTTP ${expectedStatus}`);
      await r.body?.cancel();
    }

    // 10. Operational dispatch boundary: live Track B optimizer still works untouched
    const optRes = await fetch(`${url}/api/storage/optimize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ windowHours: 48, horizonHours: 24, batteryCapacityKwh: 120, maxPowerKw: 40 }),
    });
    assert.equal(optRes.status, 200);
    const opt = await optRes.json();
    assert.equal(opt.solver, 'highs@1.16.1 (WASM, MIT)');
    assert.equal(opt.rollingForecastMilp.isOracleDiagnostic, false);
    assert.equal(opt.rollingForecastMilp.validationViolations, 0);
    assert.equal(opt.perfectForesightOracle.isOracleDiagnostic, true);
  } finally {
    await app.close();
  }
});

test('Stage 2G adaptation eligibility gate & SQLite restart recovery', async () => {
  // Insufficient samples (< 168h)
  const rShort = evaluateAdaptationEligibility(Array.from({ length: 100 }, (_, i) => ({ ts: new Date(Date.UTC(2024, 6, 1) + i * 3_600_000).toISOString() })));
  assert.equal(rShort.eligible, false);
  assert.equal(rShort.status, 'rejected_insufficient_samples');

  // Single season (>= 168h but only summer!)
  const rOneSeason = evaluateAdaptationEligibility(Array.from({ length: 300 }, (_, i) => ({ ts: new Date(Date.UTC(2024, 6, 1) + i * 3_600_000).toISOString() })));
  assert.equal(rOneSeason.eligible, false);
  assert.equal(rOneSeason.status, 'rejected_seasonally_unrepresentative');

  // Multi-season (>= 168h and >= 2 seasons)
  const rMulti = evaluateAdaptationEligibility([
    ...Array.from({ length: 100 }, (_, i) => ({ ts: new Date(Date.UTC(2024, 6, 1) + i * 3_600_000).toISOString() })),
    ...Array.from({ length: 100 }, (_, i) => ({ ts: new Date(Date.UTC(2024, 10, 1) + i * 3_600_000).toISOString() })),
  ]);
  assert.equal(rMulti.eligible, true);
  assert.equal(rMulti.status, 'eligible_for_shadow_adaptation');

  // Temp-file SQLite DB restart and recovery test
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridlens-2g-'));
  const dbFile = path.join(tmpDir, 'restart-test.db');
  try {
    const app1 = createGridLensApp({ env: { DB_PATH: dbFile, PORT: '0', LOG_LEVEL: 'silent', WEATHER_API_ENABLED: 'false' }, seedHours: 168 });
    try {
      const s1 = await app1.listen(0, '127.0.0.1');
      const dr = await (await fetch(`${s1.url}/api/reliability/drift?assetId=PV-NORTH-01&persist=1`)).json();
      assert.ok(dr.persistedRunId > 0);
      const shPersist = await fetch(`${s1.url}/api/reliability/shadow?assetId=PV-NORTH-01&persist=1`);
      assert.equal(shPersist.status, 200);
      await shPersist.json();
    } finally {
      await app1.close();
    }

    // Restart completely from persisted file DB
    const app2 = createGridLensApp({ env: { DB_PATH: dbFile, PORT: '0', LOG_LEVEL: 'silent', WEATHER_API_ENABLED: 'false' }, seedHours: 168 });
    try {
      const s2 = await app2.listen(0, '127.0.0.1');
      const ov2 = await (await fetch(`${s2.url}/api/reliability/overview`)).json();
      assert.equal(ov2.persistedCounts.driftMonitorRuns, 1);
      assert.equal(ov2.persistedCounts.shadowEvalRuns, 1);
      const migs = app2.db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((r) => r.version);
      assert.ok(migs.includes(2) && migs.includes(3));
    } finally {
      await app2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
