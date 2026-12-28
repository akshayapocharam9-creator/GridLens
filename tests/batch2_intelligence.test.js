import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createGridLensApp } from '../backend/src/server.js';
import { analyzeAdvancedWindScadaPdm } from '../backend/src/services/advancedPdm.js';
import {
  computeFleetCoordinationIntelligence,
  computeResearchDiurnalComplementarity,
} from '../backend/src/services/multiAssetAnalytics.js';
import { openDatabase } from '../backend/src/db/database.js';
import { seedDatabase } from '../backend/src/db/seed.js';

const HOUR_MS = 3_600_000;

test('Phase 8C analyzeAdvancedWindScadaPdm detects rotor stall, windy zero-output, pitch feathering, thermal spike, and stuck anemometer', () => {
  const rows = [];
  const startMs = Date.parse('2025-01-01T00:00:00Z');
  for (let i = 0; i < 400; i += 1) {
    const isEval = i >= 200;
    const windMs = 7 + (i % 4) * 0.4;
    let powerKw = 650 + (windMs - 7) * 140;
    let rotorRpm = 11.5;
    let pitchDeg = 1.0;
    let nacelleTempC = 32;
    let isStopHour = false;
    let stopEvents = 0;

    if (isEval && i >= 250 && i < 258) {
      // Rotor stall + windy zero-output during recorded stop
      powerKw = 0;
      rotorRpm = 0.2;
      pitchDeg = 85;
      isStopHour = true;
      stopEvents = 1;
    } else if (isEval && i >= 300 && i < 306) {
      // Severe nacelle thermal spike
      nacelleTempC = 72;
      isStopHour = true;
      stopEvents = 1;
    } else if (isEval && i >= 340 && i < 346) {
      // Stuck anemometer (constant wind reading across 6 hours)
      const stuckW = 8.1;
      rows.push({
        ts: new Date(startMs + i * HOUR_MS).toISOString(),
        tsMs: startMs + i * HOUR_MS,
        powerKw: 790 + (i % 3) * 15,
        windMs: stuckW,
        ambientTempC: 10,
        nacelleTempC: 32,
        pitchDeg: 1.0,
        rotorRpm: 11.8,
        validSamples: 6,
        expectedSamples: 6,
        isComplete: true,
        isStopHour: false,
        stopEvents: 0,
        warningEvents: 0,
      });
      continue;
    }

    rows.push({
      ts: new Date(startMs + i * HOUR_MS).toISOString(),
      tsMs: startMs + i * HOUR_MS,
      powerKw,
      windMs,
      ambientTempC: 10,
      nacelleTempC,
      pitchDeg,
      rotorRpm,
      validSamples: 6,
      expectedSamples: 6,
      isComplete: true,
      isStopHour,
      stopEvents,
      warningEvents: 0,
    });
  }

  const out = analyzeAdvancedWindScadaPdm(rows, { ratedPowerKw: 2050, trainRatio: 0.5 });
  assert.equal(out.sufficientData, true);
  assert.equal(out.isVerifiedFailurePrediction, false);
  assert.ok(out.metricsByMode.balanced_fusion.recall >= 0.9, `expected high recall, got ${out.metricsByMode.balanced_fusion.recall}`);
  assert.ok(out.metricsByMode.rotor_stall_only.tp >= 8);
  assert.ok(out.metricsByMode.windy_zero_only.tp >= 8);
  assert.ok(out.metricsByMode.pitch_feather_only.tp >= 8);
  assert.ok(out.sensorHealth.stuckAnemometerHours >= 1);
  assert.ok(out.sensorHealth.healthScore < 100);
});

test('Phase 9 diurnal complementarity enforces separate-site disclosure and fleet coordination computes self-consumption', () => {
  const startMs = Date.parse('2025-01-01T00:00:00Z');
  const windHourly = [];
  const solarHourly = [];
  for (let i = 0; i < 48; i += 1) {
    const h = i % 24;
    windHourly.push({ tsMs: startMs + i * HOUR_MS, cf: h >= 18 || h <= 6 ? 0.42 : 0.14 });
    solarHourly.push({ tsMs: startMs + i * HOUR_MS, cf: h >= 8 && h <= 16 ? 0.55 : 0.0 });
  }
  const comp = computeResearchDiurnalComplementarity({
    windHourly,
    solarHourly,
    windLabel: 'Synthetic Wind Site A',
    solarLabel: 'Synthetic Solar Site B',
    solarUtcOffsetH: 0,
  });
  assert.equal(comp.strictlySeparateSites, true);
  assert.match(comp.note, /separate physical sites/i);
  assert.ok(comp.diurnalPearsonR < 0);
  assert.ok(comp.varianceSmoothingPct > 0);

  const db = openDatabase(':memory:');
  try {
    seedDatabase(db, { hours: 96 });
    const coord = computeFleetCoordinationIntelligence(db, { windowHours: 96 });
    assert.equal(coord.sufficientData, true);
    assert.equal(coord.advisoryOnly, true);
    assert.ok(coord.coordination.selfConsumptionPct >= 0 && coord.coordination.selfConsumptionPct <= 100);
    assert.ok(coord.coordination.renewableCoveragePct >= 0 && coord.coordination.renewableCoveragePct <= 100);
    assert.ok(Number.isFinite(coord.coordination.meanGenRampKw));
  } finally {
    db.close();
  }
});

test('GET /api/intelligence/batch2 serves cached Batch 2 results with zero violations, honest promotion flags, no path leaks, and valid UI modules', async () => {
  const full = path.resolve('data/benchmarks/batch2_unified_results.json');
  if (!fs.existsSync(full)) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridlens-batch2-api-'));
  const app = createGridLensApp({
    env: { DB_PATH: path.join(dir, 'test.db'), WEATHER_API_ENABLED: 'false', LOG_LEVEL: 'error', AUTH_REQUIRED: 'true' },
    seedHours: 96,
  });
  const { url } = await app.listen(0, '127.0.0.1');
  try {
    const r1 = await fetch(`${url}/api/intelligence/batch2?hours=96`);
    assert.equal(r1.status, 200);
    const raw1 = await r1.text();
    assert.equal(raw1.includes('OneDrive'), false);
    assert.equal(raw1.includes('C:\\'), false);
    const j1 = JSON.parse(raw1);
    assert.equal(j1.rawDataExposed, false);
    assert.equal(j1.advisoryOnly, true);
    assert.equal(j1.isVerifiedFailurePrediction, false);
    assert.equal(j1.autoPromoted, false);
    assert.equal(j1.operationalFallback, 'seasonal_naive_24h');
    assert.equal(j1.trackC_unifiedDispatch.totalSafetyViolations, 0);
    assert.equal(j1.trackC_unifiedDispatch.totalBlocks, 4);
    assert.equal(j1.trackC_unifiedDispatch.globalHolmFamilySize, 8);
    assert.equal(j1.liveFleetCoordination.sufficientData, true);

    // Second request exercises mtime-keyed JSON cache
    const r2 = await fetch(`${url}/api/intelligence/batch2?hours=96`);
    assert.equal(r2.status, 200);
    const j2 = await r2.json();
    assert.equal(j2.generatedAt, j1.generatedAt);

    // Verify protected mutation stays protected under AUTH_REQUIRED=true
    const mut = await fetch(`${url}/api/simulator/tick`, { method: 'POST' });
    await mut.arrayBuffer();
    assert.equal(mut.status, 401);

    // Verify updated frontend view modules load with HTTP 200
    for (const p of ['/src/api.js', '/src/views/reliability.js', '/src/views/forecast.js', '/src/views/storage.js']) {
      const vr = await fetch(`${url}${p}`);
      await vr.arrayBuffer();
      assert.equal(vr.status, 200, `${p} must return 200`);
    }
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
