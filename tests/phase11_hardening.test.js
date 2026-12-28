import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createGridLensApp } from '../backend/src/server.js';

test('Phase 11 security hardening: malformed URLs and cookies return clean 400/200 without 500 or crashes, and X-Request-Id is sanitized', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridlens-p11-sec-'));
  const app = createGridLensApp({
    env: { DB_PATH: path.join(dir, 'test.db'), WEATHER_API_ENABLED: 'false', LOG_LEVEL: 'error', AUTH_REQUIRED: 'true' },
    seedHours: 72,
  });
  const { url } = await app.listen(0, '127.0.0.1');
  try {
    // 1. Malformed percent-encoding in pathname must return 400 INVALID_URL
    const rBadUrl = await fetch(`${url}/%E0%A4%A`);
    const jBadUrl = await rBadUrl.json();
    assert.equal(rBadUrl.status, 400);
    assert.equal(jBadUrl.error.code, 'INVALID_URL');

    // 2. Malformed percent-encoding in cookie must NOT crash /api/auth/me
    const rBadCookie = await fetch(`${url}/api/auth/me`, {
      headers: { Cookie: 'gridlens_session=%E0%A4%A' },
    });
    const jBadCookie = await rBadCookie.json();
    assert.equal(rBadCookie.status, 200);
    assert.equal(jBadCookie.authenticated, false);

    // 3. Invalid X-Request-Id header is replaced with a safe generated ID
    const rReqId = await fetch(`${url}/api/health`, {
      headers: { 'X-Request-Id': 'bad id with spaces & symbols!!' },
    });
    await rReqId.arrayBuffer();
    assert.equal(rReqId.status, 200);
    assert.match(rReqId.headers.get('x-request-id'), /^[A-Za-z0-9._-]{1,64}$/);
    assert.notEqual(rReqId.headers.get('x-request-id'), 'bad id with spaces & symbols!!');

    // 4. All protected mutation endpoints reject anonymous requests when AUTH_REQUIRED=true
    for (const [method, ep] of [
      ['POST', '/api/simulator/tick'],
      ['POST', '/api/telemetry/ingest'],
      ['PATCH', '/api/settings'],
      ['GET', '/api/admin/users'],
      ['GET', '/api/admin/audit'],
    ]) {
      const r = await fetch(`${url}${ep}`, { method });
      await r.arrayBuffer();
      assert.equal(r.status, 401, `${method} ${ep} must require authentication`);
    }
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 11 & 12 product integration: all 9 views load, intelligence boundaries remain advisory-only, and zero local paths leak', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridlens-p11-int-'));
  const app = createGridLensApp({
    env: { DB_PATH: path.join(dir, 'test.db'), WEATHER_API_ENABLED: 'false', LOG_LEVEL: 'error' },
    seedHours: 96,
  });
  const { url } = await app.listen(0, '127.0.0.1');
  try {
    // 1. All 9 operator/admin view modules + entrypoint + client serve HTTP 200
    const assets = [
      '/src/main.js',
      '/src/api.js',
      '/src/views/overview.js',
      '/src/views/assets.js',
      '/src/views/forecast.js',
      '/src/views/storage.js',
      '/src/views/faults.js',
      '/src/views/reliability.js',
      '/src/views/assistant.js',
      '/src/views/settings.js',
      '/src/views/admin.js',
      '/manifest.webmanifest',
      '/sw.js',
    ];
    for (const a of assets) {
      const r = await fetch(`${url}${a}`);
      await r.arrayBuffer();
      assert.equal(r.status, 200, `${a} should return HTTP 200`);
      if (a === '/sw.js') {
        assert.match(r.headers.get('cache-control') || '', /no-store/i);
      }
    }

    // 2. Benchmarks API caching & strict separation
    const b1 = await (await fetch(`${url}/api/benchmarks`)).json();
    const b2 = await (await fetch(`${url}/api/benchmarks`)).json();
    assert.equal(b1.strictlySeparateSites, true);
    assert.equal(b1.rawDataExposed, false);
    assert.equal(b1.generatedAt, b2.generatedAt);

    // 3. Experimental intelligence boundaries & zero path leaks across all intelligence endpoints
    for (const ep of [
      '/api/reliability/overview',
      '/api/intelligence/maintenance?hours=96',
      '/api/intelligence/forecast-benchmarks',
      '/api/intelligence/phase8b',
      '/api/intelligence/batch2?hours=96',
    ]) {
      const r = await fetch(`${url}${ep}`);
      const txt = await r.text();
      assert.equal(r.status, 200, `${ep} should return 200`);
      assert.equal(txt.includes('OneDrive'), false, `${ep} must not leak local OneDrive path`);
      assert.equal(txt.includes('C:\\'), false, `${ep} must not leak Windows drive path`);
      const body = JSON.parse(txt);
      if (body.operationalBoundaries) {
        assert.equal(body.operationalBoundaries.autoPromoteEnabled, false);
        assert.equal(body.operationalBoundaries.physicalControlEnabled, false);
        assert.equal(body.operationalBoundaries.operationalFallback, 'seasonal_naive_24h');
      }
      if ('autoPromoted' in body) {
        assert.equal(body.autoPromoted, false, `${ep} must not auto-promote experimental models`);
      }
      if ('isVerifiedFailurePrediction' in body) {
        assert.equal(body.isVerifiedFailurePrediction, false, `${ep} must disclaim failure prediction`);
      }
    }
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
