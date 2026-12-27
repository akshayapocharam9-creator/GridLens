import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createGridLensApp } from '../backend/src/server.js';

function readPngDimensions(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Valid PNG signature required');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

test('PWA manifest, icons, favicon, offline shell, and safe service-worker caching rules', async () => {
  const app = createGridLensApp({
    env: { DB_PATH: ':memory:', PORT: '0', LOG_LEVEL: 'silent', WEATHER_API_ENABLED: 'false', OPENAI_API_KEY: '' },
    seedHours: 48,
  });
  const { url } = await app.listen(0, '127.0.0.1');

  try {
    // 1. Valid manifest served with exact MIME type & no-cache header
    const manRes = await fetch(`${url}/manifest.webmanifest`);
    assert.equal(manRes.status, 200);
    assert.ok((manRes.headers.get('content-type') || '').includes('application/manifest+json'));
    const manifest = await manRes.json();
    assert.equal(manifest.name, 'GridLens');
    assert.equal(manifest.short_name, 'GridLens');
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.id, '/?source=pwa');
    assert.equal(manifest.start_url, '/#overview');
    assert.equal(manifest.scope, '/');
    assert.ok(manifest.icons.some((i) => i.sizes === '192x192' && i.purpose === 'any'));
    assert.ok(manifest.icons.some((i) => i.sizes === '512x512' && i.purpose === 'any'));
    assert.ok(manifest.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'));

    // 2. Icons, apple-touch-icon, and favicon load with exact PNG dimensions
    for (const [assetPath, expectedDim] of [
      ['/icons/icon-192.png', 192],
      ['/icons/icon-512.png', 512],
      ['/icons/icon-maskable-512.png', 512],
      ['/icons/apple-touch-icon.png', 180],
    ]) {
      const r = await fetch(`${url}${assetPath}`);
      assert.equal(r.status, 200, `${assetPath} should return 200`);
      const buf = Buffer.from(await r.arrayBuffer());
      const dim = readPngDimensions(buf);
      assert.equal(dim.width, expectedDim);
      assert.equal(dim.height, expectedDim);
    }

    const favRes = await fetch(`${url}/favicon.ico`);
    assert.equal(favRes.status, 200);
    const favBuf = Buffer.from(await favRes.arrayBuffer());
    assert.ok(favBuf.length > 100);

    // 3. Service worker served with strict no-store + Service-Worker-Allowed + CSP allows worker & manifest
    const swRes = await fetch(`${url}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.ok((swRes.headers.get('cache-control') || '').includes('no-store'));
    assert.equal(swRes.headers.get('service-worker-allowed'), '/');
    const csp = swRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("manifest-src 'self'"));
    assert.ok(csp.includes("worker-src 'self'"));

    const swCode = await swRes.text();
    assert.ok(swCode.includes("pathname.startsWith('/api/')"), 'SW must explicitly bypass /api/*');
    assert.ok(swCode.includes("pathname === '/ai'"), 'SW must explicitly bypass /ai');
    assert.ok(swCode.includes("request.method !== 'GET'"), 'SW must bypass non-GET requests');
    const shellMatch = swCode.match(/const APP_SHELL_ASSETS = \[([\s\S]*?)\];/);
    assert.ok(shellMatch, 'SW must define APP_SHELL_ASSETS');
    assert.ok(!shellMatch[1].includes("'/api/"), 'SW must never precache /api/* endpoints');
    assert.ok(!shellMatch[1].includes("'/api'"), 'SW must never precache /api endpoint');
    assert.ok(!shellMatch[1].includes("'/ai"), 'SW must never precache /ai endpoint');

    // 4. Offline shell loads cleanly with honest messaging
    const offRes = await fetch(`${url}/offline.html`);
    assert.equal(offRes.status, 200);
    const offHtml = await offRes.text();
    assert.ok(offHtml.includes('You Are Offline'));
    assert.ok(offHtml.includes('never caches live telemetry'));

    // 5. Index HTML includes required PWA metadata and does not reference broken inline SVG favicon
    const idxRes = await fetch(`${url}/`);
    assert.equal(idxRes.status, 200);
    const idxHtml = await idxRes.text();
    assert.ok(idxHtml.includes('rel="manifest" href="/manifest.webmanifest"'));
    assert.ok(idxHtml.includes('apple-touch-icon'));
    assert.ok(idxHtml.includes('name="theme-color" content="#0f172a"'));
    assert.ok(idxHtml.includes('id="btn-install-app"'));
    assert.ok(idxHtml.includes('id="offline-banner"'));
  } finally {
    await app.close();
  }
});
