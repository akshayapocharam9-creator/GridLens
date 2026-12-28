import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createGridLensApp } from '../backend/src/server.js';
import {
  buildCausalLocalHourEwmaCorrectedSeries,
  buildCausalSeasonLocalHourHybridSeries,
  getLocalHour,
  getSeasonLabel,
} from '../backend/src/services/seasonalDuskCalibration.js';

const HOUR_MS = 3_600_000;

test('local hour and season helpers respect fixed UTC offset cleanly', () => {
  const winterMs = Date.parse('2024-12-15T23:00:00Z'); // 16:00 MST (UTC-7)
  assert.equal(getLocalHour(winterMs, -7), 16);
  assert.equal(getSeasonLabel(winterMs), 'winter');
  assert.equal(getSeasonLabel(Date.parse('2024-10-10T00:00:00Z')), 'autumn');
  assert.equal(getSeasonLabel(Date.parse('2025-04-10T00:00:00Z')), 'spring');
  assert.equal(getSeasonLabel(Date.parse('2024-07-10T00:00:00Z')), 'summer');
});

test('causal local-hour EWMA calibrator flips cleanly across Autumn -> Winter sign reversal and obeys strict prefix invariance', () => {
  const days = 30;
  const n = days * 24;
  const startMs = Date.parse('2024-11-15T07:00:00Z'); // 00:00 MST
  const tsMs = Array.from({ length: n }, (_, i) => startMs + i * HOUR_MS);
  const elevDeg = tsMs.map((_, i) => {
    const lh = i % 24;
    if (lh === 16) return 9.5;
    if (lh === 12) return 28;
    return -15;
  });

  // Days 0..14 (Autumn-like): NWP under-predicts h16 by -200 kW
  // Days 15..29 (Winter-like): NWP OVER-predicts h16 by +240 kW
  const actualKw = elevDeg.map((e, i) => {
    if (e === 12) return 2000;
    if (e === 9.5) return Math.floor(i / 24) < 15 ? 1000 : 410;
    return 0;
  });
  const predKw = elevDeg.map((e, i) => {
    if (e === 12) return 2000;
    if (e === 9.5) return Math.floor(i / 24) < 15 ? 800 : 650;
    return 0;
  });

  const corr = buildCausalLocalHourEwmaCorrectedSeries({
    tsMs,
    predKw,
    actualKw,
    elevDeg,
    dcKw: 4738,
    acKw: 3820,
    mount: 'single_axis_tracker',
    utcOffsetH: -7,
    revealLagSteps: 24,
    alpha: 0.35,
    minHourSamples: 2,
    damping: 0.9,
  });

  // Late Autumn (day 14, h16): should move UP from 800 toward 1000
  const lateAutIdx = 14 * 24 + 16;
  assert.ok(corr[lateAutIdx] > 940, `Expected autumn correction near 1000, got ${corr[lateAutIdx]}`);

  // Late Winter (day 29, h16): should adapt DOWN from 650 toward 410 (no smearing!)
  const lateWinIdx = 29 * 24 + 16;
  assert.ok(corr[lateWinIdx] < 480, `Expected winter correction near 410, got ${corr[lateWinIdx]}`);

  // Night hours remain strictly 0
  assert.equal(corr[0], 0);
  assert.equal(corr[29 * 24 + 2], 0);

  // Strict causal prefix-invariance proof: corrupt future actualKw after lateAutIdx - 24
  const corrupted = actualKw.slice();
  for (let j = lateAutIdx - 23; j < n; j += 1) corrupted[j] = 9999;
  const corrP = buildCausalLocalHourEwmaCorrectedSeries({
    tsMs, predKw, actualKw: corrupted, elevDeg, dcKw: 4738, acKw: 3820, mount: 'single_axis_tracker',
    utcOffsetH: -7, revealLagSteps: 24, alpha: 0.35, minHourSamples: 2, damping: 0.9,
  });
  for (let t = 0; t <= lateAutIdx; t += 1) {
    assert.equal(corrP[t], corr[t], `Future leakage detected at t=${t}`);
  }
});

test('causal hybrid skill-gated calibrator shrinks toward accurate naive on noisy dusk hours and stays prefix-invariant', () => {
  const days = 20;
  const n = days * 24;
  const startMs = Date.parse('2024-12-01T07:00:00Z');
  const tsMs = Array.from({ length: n }, (_, i) => startMs + i * HOUR_MS);
  const elevDeg = tsMs.map((_, i) => (i % 24 === 16 ? 8.9 : -12));
  // Alternating wild NWP error vs tight naive error at h16
  const actualKw = elevDeg.map((e) => (e > 0 ? 400 : 0));
  const naiveKw = elevDeg.map((e) => (e > 0 ? 395 : 0));
  const predKw = elevDeg.map((e, i) => (e > 0 ? (Math.floor(i / 24) % 2 === 0 ? 900 : 50) : 0));

  const out = buildCausalSeasonLocalHourHybridSeries({
    tsMs, predKw, naiveKw, actualKw, elevDeg,
    dcKw: 4738, acKw: 3820, mount: 'single_axis_tracker',
    utcOffsetH: -7, revealLagSteps: 24,
  });

  const lastIdx = (days - 1) * 24 + 16;
  const errHybrid = Math.abs(out[lastIdx] - actualKw[lastIdx]);
  const errRaw = Math.abs(predKw[lastIdx] - actualKw[lastIdx]);
  assert.ok(errHybrid < errRaw * 0.25, `Hybrid (${errHybrid}) should shrink close to naive vs raw (${errRaw})`);

  // Prefix invariance check
  const perturbed = actualKw.slice();
  for (let j = lastIdx - 23; j < n; j += 1) perturbed[j] = 12345;
  const outP = buildCausalSeasonLocalHourHybridSeries({
    tsMs, predKw, naiveKw, actualKw: perturbed, elevDeg,
    dcKw: 4738, acKw: 3820, mount: 'single_axis_tracker',
    utcOffsetH: -7, revealLagSteps: 24,
  });
  for (let t = 0; t <= lastIdx; t += 1) {
    assert.equal(outP[t], out[t], `Hybrid future leakage at t=${t}`);
  }
});

test('GET /api/reliability/overview exposes Phase 7C/7D shadow comparison honestly without auto-promotion or path leaks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridlens-p7d-'));
  const app = createGridLensApp({
    env: { DB_PATH: path.join(dir, 'test.db'), WEATHER_API_ENABLED: 'false', LOG_LEVEL: 'error' },
    seedHours: 168,
  });
  const { url } = await app.listen(0, '127.0.0.1');
  try {
    const res = await fetch(`${url}/api/reliability/overview`);
    assert.equal(res.status, 200);
    const raw = await res.text();
    assert.equal(raw.includes('OneDrive'), false);
    assert.equal(raw.includes('C:\\'), false);
    const json = JSON.parse(raw);
    const sb = json.researchBenchmarks.seasonalDuskBenchmark;
    assert.ok(sb, 'seasonalDuskBenchmark must be present');
    assert.equal(sb.operationalFallback, 'seasonal_naive_24h');
    assert.equal(sb.autoPromoted, false);
    assert.equal(sb.summerOutOfSampleAvailable, false);
    assert.equal(sb.forecast9068_4975h.length, 4);
    assert.equal(json.operationalBoundaries.operationalFallback, 'seasonal_naive_24h');
    assert.equal(json.operationalBoundaries.autoPromoteEnabled, false);

    // Ensure frontend reliability view module serves cleanly
    const vr = await fetch(`${url}/src/views/reliability.js`);
    await vr.arrayBuffer();
    assert.equal(vr.status, 200);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
