import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createGridLensApp } from '../backend/src/server.js';
import { hashPassword, hashSessionToken, verifyPassword } from '../backend/src/services/auth.js';

function makeTempDbPath(prefix = 'gridlens-hardening') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  return { dir, dbPath: path.join(dir, 'test.db') };
}

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows may briefly hold handle after close
  }
}

function extractSessionCookie(res) {
  const raw = res.headers.get('set-cookie') || '';
  const m = raw.match(/gridlens_session=([^;]+)/);
  return m ? `gridlens_session=${m[1]}` : '';
}

function extractRawToken(cookieStr) {
  const m = cookieStr.match(/gridlens_session=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

async function drainJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

test('password hashing uses unique random salt (scrypt) and rejects wrong/malformed hashes', () => {
  const h1 = hashPassword('CorrectHorseBattery99!');
  const h2 = hashPassword('CorrectHorseBattery99!');
  assert.notEqual(h1, h2, 'Each password hash must use a unique salt');
  assert.ok(h1.startsWith('scrypt$'));
  assert.equal(verifyPassword('CorrectHorseBattery99!', h1), true);
  assert.equal(verifyPassword('WrongPassword!', h1), false);
  assert.equal(verifyPassword('CorrectHorseBattery99!', 'plaintext'), false);
  assert.equal(verifyPassword('CorrectHorseBattery99!', 'scrypt$bad$hash'), false);
});

test('no default admin exists without env vars; env bootstrap creates admin cleanly', async () => {
  const { dir, dbPath } = makeTempDbPath('gridlens-noadmin');
  const app = createGridLensApp({
    env: { DB_PATH: dbPath, WEATHER_API_ENABLED: 'false', AUTH_REQUIRED: 'true', LOG_LEVEL: 'error' },
    seedHours: 168,
  });
  try {
    const adminCount = app.db.prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'").get().cnt;
    assert.equal(adminCount, 0, 'Must never seed hardcoded default admin credentials');
  } finally {
    await app.close();
    cleanupTempDir(dir);
  }
});

test('production auth, RBAC, SHA-256 session storage, CSRF, isolation, and public showcase', async () => {
  const { dir, dbPath } = makeTempDbPath('gridlens-auth');
  const app = createGridLensApp({
    env: {
      DB_PATH: dbPath,
      NODE_ENV: 'production',
      WEATHER_API_ENABLED: 'false',
      LOG_LEVEL: 'error',
      ADMIN_EMAIL: 'admin@gridlens.test',
      ADMIN_PASSWORD: 'StrongAdminPassword!2026',
    },
    seedHours: 168,
  });
  const { url } = await app.listen(0, '127.0.0.1');

  try {
    // 1. Health & readiness endpoints
    const healthRes = await fetch(`${url}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await drainJson(healthRes);
    assert.equal(health.status, 'ok');
    assert.equal(health.authRequired, true);
    assert.equal(typeof health.uptimeSeconds, 'number');

    const readyRes = await fetch(`${url}/api/health/ready`);
    assert.equal(readyRes.status, 200);
    const ready = await drainJson(readyRes);
    assert.equal(ready.status, 'ready');

    // 2. Public read-only Guest Demo showcase stays 200 (all core read endpoints + frontend views)
    const publicGets = [
      '/',
      '/api/auth/me',
      '/api/overview',
      '/api/assets',
      '/api/faults',
      '/api/benchmarks',
      '/api/reliability/overview',
      '/api/reliability/drift?assetId=PV-NORTH-01',
      '/api/reliability/shadow?assetId=PV-NORTH-01',
      '/api/settings',
      '/src/views/overview.js',
      '/src/views/assets.js',
      '/src/views/forecast.js',
      '/src/views/storage.js',
      '/src/views/faults.js',
      '/src/views/reliability.js',
      '/src/views/assistant.js',
      '/src/views/settings.js',
    ];
    for (const p of publicGets) {
      const r = await fetch(`${url}${p}`);
      await r.arrayBuffer();
      assert.equal(r.status, 200, `Public route ${p} should be 200 in guest mode`);
    }

    // Stateless simulation stays public in guest mode
    const simRes = await fetch(`${url}/api/storage/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ windowHours: 48 }),
    });
    assert.equal(simRes.status, 200);
    await drainJson(simRes);

    // 3. Unauthenticated mutations MUST fail with 401 when NODE_ENV=production
    const unauthMutations = [
      { url: '/api/simulator/tick', method: 'POST' },
      { url: '/api/telemetry/ingest', method: 'POST', body: { assetId: 'PV-NORTH-01', reading: { ts: '2026-01-01T00:00:00Z', power_kw: 10 } } },
      { url: '/api/telemetry/upload-csv', method: 'POST', body: { assetId: 'PV-NORTH-01', csv: 'ts,power_kw\n2026-01-01T00:00:00Z,10' } },
      { url: '/api/settings', method: 'PATCH', body: { flatTariffPerKwh: 9.9 } },
      { url: '/api/faults/1', method: 'PATCH', body: { status: 'resolved' } },
      { url: '/api/reliability/drift?assetId=PV-NORTH-01&persist=1', method: 'GET' },
      { url: '/api/reliability/shadow?assetId=PV-NORTH-01&persist=1', method: 'GET' },
      { url: '/api/auth/audit', method: 'GET' },
    ];
    for (const m of unauthMutations) {
      const r = await fetch(`${url}${m.url}`, {
        method: m.method,
        headers: m.body ? { 'Content-Type': 'application/json' } : undefined,
        body: m.body ? JSON.stringify(m.body) : undefined,
      });
      await drainJson(r);
      assert.equal(r.status, 401, `Unauth ${m.method} ${m.url} must return 401`);
    }

    // 4. Self-registration ALWAYS forces 'viewer' even when caller tries role:'admin'
    const regARes = await fetch(`${url}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'alice@example.com',
        password: 'AlicePassword!123',
        displayName: 'Alice',
        role: 'admin',
      }),
    });
    assert.equal(regARes.status, 201);
    const setCookieA = regARes.headers.get('set-cookie') || '';
    assert.ok(setCookieA.includes('HttpOnly'), 'Cookie must be HttpOnly');
    assert.ok(setCookieA.includes('SameSite=Lax'), 'Cookie must be SameSite=Lax');
    assert.ok(setCookieA.includes('Secure'), 'Cookie must be Secure in production');
    const regA = await drainJson(regARes);
    assert.equal(regA.user.role, 'viewer', 'Self-registration must never allow privilege escalation');
    const cookieA = extractSessionCookie(regARes);
    const rawTokenA = extractRawToken(cookieA);

    // Confirm raw token is NEVER stored in SQLite; only SHA-256 hash is stored
    const dbTokenRow = app.db.prepare('SELECT token_hash FROM sessions WHERE user_id = ?').get(regA.user.id);
    assert.ok(dbTokenRow);
    assert.notEqual(dbTokenRow.token_hash, rawTokenA, 'Raw session token must never be stored');
    assert.equal(dbTokenRow.token_hash, hashSessionToken(rawTokenA));

    // Register second viewer Bob
    const regBRes = await fetch(`${url}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'bob@example.com', password: 'BobPassword!123', displayName: 'Bob' }),
    });
    assert.equal(regBRes.status, 201);
    await drainJson(regBRes);
    const cookieB = extractSessionCookie(regBRes);

    // 5. Viewer RBAC: gets 403 on fleet mutations and admin audit log
    const viewerPatch = await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ flatTariffPerKwh: 8.5 }),
    });
    await drainJson(viewerPatch);
    assert.equal(viewerPatch.status, 403);

    const viewerAudit = await fetch(`${url}/api/auth/audit`, { headers: { Cookie: cookieA } });
    await drainJson(viewerAudit);
    assert.equal(viewerAudit.status, 403);

    // 6. CSRF Origin mismatch & Sec-Fetch-Site cross-site blocked
    const host = new URL(url).host;
    const csrfBad = await fetch(`${url}/api/assistant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA, Origin: 'https://evil.example' },
      body: JSON.stringify({ message: 'status' }),
    });
    await drainJson(csrfBad);
    assert.equal(csrfBad.status, 403);

    const csrfFetchSite = await fetch(`${url}/api/assistant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA, 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ message: 'status' }),
    });
    await drainJson(csrfFetchSite);
    assert.equal(csrfFetchSite.status, 403);

    // 7. Cross-user assistant message isolation (Guest vs Alice vs Bob)
    const guestAsk = await fetch(`${url}/api/assistant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'GUEST_SECRET_TOKEN_000' }),
    });
    assert.equal(guestAsk.status, 200);
    await drainJson(guestAsk);

    const aliceAsk = await fetch(`${url}/api/assistant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA, Origin: `http://${host}` },
      body: JSON.stringify({ message: 'ALICE_PRIVATE_QUESTION_111' }),
    });
    assert.equal(aliceAsk.status, 200);
    await drainJson(aliceAsk);

    const bobHistRes = await fetch(`${url}/api/assistant/history`, { headers: { Cookie: cookieB } });
    const bobHist = await drainJson(bobHistRes);
    assert.equal(bobHist.scoped, 'user');
    assert.equal(bobHist.messages.length, 0, 'Bob must not see Alice or guest messages');

    const aliceHistRes = await fetch(`${url}/api/assistant/history`, { headers: { Cookie: cookieA } });
    const aliceHist = await drainJson(aliceHistRes);
    assert.equal(aliceHist.messages.some((m) => m.content.includes('ALICE_PRIVATE_QUESTION_111')), true);
    assert.equal(aliceHist.messages.some((m) => m.content.includes('GUEST_SECRET_TOKEN_000')), false);

    const guestHistRes = await fetch(`${url}/api/assistant/history`);
    const guestHist = await drainJson(guestHistRes);
    assert.equal(guestHist.scoped, 'guest');
    assert.equal(guestHist.messages.some((m) => m.content.includes('GUEST_SECRET_TOKEN_000')), true);
    assert.equal(guestHist.messages.some((m) => m.content.includes('ALICE_PRIVATE_QUESTION_111')), false);

    // 8. Admin login, fleet mutation, persist=1, and audit_log verification
    const adminLogin = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@gridlens.test', password: 'StrongAdminPassword!2026' }),
    });
    assert.equal(adminLogin.status, 200);
    const adminBody = await drainJson(adminLogin);
    assert.equal(adminBody.user.role, 'admin');
    const cookieAdmin = extractSessionCookie(adminLogin);

    const tickRes = await fetch(`${url}/api/simulator/tick`, {
      method: 'POST',
      headers: { Cookie: cookieAdmin },
    });
    assert.equal(tickRes.status, 201);
    await drainJson(tickRes);

    const persistDrift = await fetch(`${url}/api/reliability/drift?assetId=PV-NORTH-01&persist=1`, {
      headers: { Cookie: cookieAdmin },
    });
    assert.equal(persistDrift.status, 200);
    await drainJson(persistDrift);

    const auditRes = await fetch(`${url}/api/auth/audit`, { headers: { Cookie: cookieAdmin } });
    assert.equal(auditRes.status, 200);
    const audit = await drainJson(auditRes);
    const actions = audit.entries.map((e) => e.action);
    assert.ok(actions.includes('user_register'));
    assert.ok(actions.includes('user_login'));
    assert.ok(actions.includes('simulator_tick'));
    assert.ok(actions.includes('reliability_drift_persist'));

    // Logout destroys session immediately
    const logoutRes = await fetch(`${url}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookieAdmin },
    });
    assert.equal(logoutRes.status, 200);
    await drainJson(logoutRes);

    const afterLogout = await fetch(`${url}/api/auth/audit`, { headers: { Cookie: cookieAdmin } });
    await drainJson(afterLogout);
    assert.equal(afterLogout.status, 401);
  } finally {
    await app.close();
    cleanupTempDir(dir);
  }
});

test('25 concurrent parallel reads and writes succeed with zero SQLITE_BUSY/500 errors and persist across restart', async () => {
  const { dir, dbPath } = makeTempDbPath('gridlens-conc');
  const env = {
    DB_PATH: dbPath,
    WEATHER_API_ENABLED: 'false',
    AUTH_REQUIRED: 'true',
    RATE_LIMIT_MAX_PER_MIN: '500',
    LOG_LEVEL: 'error',
    ADMIN_EMAIL: 'ops@gridlens.test',
    ADMIN_PASSWORD: 'OperatorPassword!2026',
  };

  let app = createGridLensApp({ env, seedHours: 168 });
  let serverInfo = await app.listen(0, '127.0.0.1');
  let initialRows = 0;

  try {
    const loginRes = await fetch(`${serverInfo.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ops@gridlens.test', password: 'OperatorPassword!2026' }),
    });
    assert.equal(loginRes.status, 200);
    await drainJson(loginRes);
    const cookie = extractSessionCookie(loginRes);

    initialRows = app.db.prepare('SELECT COUNT(*) AS cnt FROM telemetry').get().cnt;

    const tasks = [];
    for (let i = 0; i < 25; i++) {
      if (i % 5 === 0) {
        tasks.push(
          fetch(`${serverInfo.url}/api/settings`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ flatTariffPerKwh: 6 + (i % 4) * 0.1 }),
          }).then(async (r) => { await drainJson(r); return r.status; })
        );
      } else if (i % 5 === 1) {
        tasks.push(
          fetch(`${serverInfo.url}/api/simulator/tick`, {
            method: 'POST',
            headers: { Cookie: cookie },
          }).then(async (r) => { await drainJson(r); return r.status; })
        );
      } else {
        tasks.push(
          fetch(`${serverInfo.url}/api/overview`).then(async (r) => { await drainJson(r); return r.status; })
        );
      }
    }

    const statuses = await Promise.all(tasks);
    for (const s of statuses) {
      assert.ok(s >= 200 && s < 300, `Concurrent request failed with status ${s}`);
    }

    // Write a final deterministic settings change right before shutdown
    const finalPatch = await fetch(`${serverInfo.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ flatTariffPerKwh: 7.42 }),
    });
    assert.equal(finalPatch.status, 200);
    await drainJson(finalPatch);

    const rowsBeforeClose = app.db.prepare('SELECT COUNT(*) AS cnt FROM telemetry').get().cnt;
    assert.ok(rowsBeforeClose > initialRows, 'Ticks must have inserted telemetry rows');

    await app.close();

    // Restart server against the exact same SQLite file and verify durability
    app = createGridLensApp({ env, seedHours: 168 });
    serverInfo = await app.listen(0, '127.0.0.1');
    const rowsAfterRestart = app.db.prepare('SELECT COUNT(*) AS cnt FROM telemetry').get().cnt;
    assert.equal(rowsAfterRestart, rowsBeforeClose, 'All telemetry must survive restart');

    const settingsRes = await fetch(`${serverInfo.url}/api/settings`);
    const settingsJson = await drainJson(settingsRes);
    assert.equal(settingsJson.settings.flatTariffPerKwh, 7.42, 'Updated settings must survive restart');
  } finally {
    await app.close();
    cleanupTempDir(dir);
  }
});

test('proxy-aware rate limiting isolates clients via X-Forwarded-For when TRUST_PROXY=true', async () => {
  const { dir, dbPath } = makeTempDbPath('gridlens-ratelimit');
  const app = createGridLensApp({
    env: {
      DB_PATH: dbPath,
      WEATHER_API_ENABLED: 'false',
      TRUST_PROXY: 'true',
      RATE_LIMIT_MAX_PER_MIN: '5',
      LOG_LEVEL: 'error',
    },
    seedHours: 168,
  });
  const { url } = await app.listen(0, '127.0.0.1');

  try {
    // Client A hits rate limit after 5 requests
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${url}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10, 10.0.0.1' },
        body: JSON.stringify({ email: 'nobody@example.com', password: 'wrongpassword' }),
      });
      await drainJson(r);
      assert.equal(r.status, 401);
    }
    const blockedA = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10, 10.0.0.1' },
      body: JSON.stringify({ email: 'nobody@example.com', password: 'wrongpassword' }),
    });
    await drainJson(blockedA);
    assert.equal(blockedA.status, 429, 'Client A should be rate-limited after exceeding limit');

    // Client B from a different X-Forwarded-For IP must NOT be blocked by Client A
    const allowedB = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.42, 10.0.0.1' },
      body: JSON.stringify({ email: 'nobody@example.com', password: 'wrongpassword' }),
    });
    await drainJson(allowedB);
    assert.equal(allowedB.status, 401, 'Client B must have an independent rate-limit bucket');
  } finally {
    await app.close();
    cleanupTempDir(dir);
  }
});
