import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createGridLensApp } from '../backend/src/server.js';
import { hashPassword, logAudit } from '../backend/src/services/auth.js';

function makeTempDbPath(prefix = 'gridlens-admin') {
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

async function drainJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

test('admin user management, RBAC, privilege-escalation guards, CSRF, audit filtering/redaction, and guest showcase', async () => {
  const { dir, dbPath } = makeTempDbPath('gridlens-admin-rbac');
  const app = createGridLensApp({
    env: {
      DB_PATH: dbPath,
      NODE_ENV: 'production',
      WEATHER_API_ENABLED: 'false',
      RATE_LIMIT_MAX_PER_MIN: '200',
      LOG_LEVEL: 'error',
      ADMIN_EMAIL: 'admin@gridlens.test',
      ADMIN_PASSWORD: 'StrongAdminPassword!2026',
    },
    seedHours: 168,
  });
  const { url } = await app.listen(0, '127.0.0.1');
  const host = new URL(url).host;

  try {
    // 1. Guest demo access & all 8 existing views + new admin view script load cleanly
    const publicRoutes = [
      '/',
      '/api/overview',
      '/api/assets',
      '/api/faults',
      '/api/benchmarks',
      '/api/reliability/overview',
      '/src/views/overview.js',
      '/src/views/assets.js',
      '/src/views/forecast.js',
      '/src/views/storage.js',
      '/src/views/faults.js',
      '/src/views/reliability.js',
      '/src/views/assistant.js',
      '/src/views/settings.js',
      '/src/views/admin.js',
    ];
    for (const p of publicRoutes) {
      const r = await fetch(`${url}${p}`);
      await r.arrayBuffer();
      assert.equal(r.status, 200, `Expected 200 for ${p}`);
    }

    // 2. Unauthenticated callers are strictly blocked from admin endpoints (401)
    for (const ep of [
      { path: '/api/admin/users', method: 'GET' },
      { path: '/api/admin/audit', method: 'GET' },
      { path: '/api/auth/audit', method: 'GET' },
      { path: '/api/admin/users/fake-id/role', method: 'PATCH', body: { role: 'operator' } },
    ]) {
      const r = await fetch(`${url}${ep.path}`, {
        method: ep.method,
        headers: ep.body ? { 'Content-Type': 'application/json' } : undefined,
        body: ep.body ? JSON.stringify(ep.body) : undefined,
      });
      await drainJson(r);
      assert.equal(r.status, 401, `Unauth ${ep.method} ${ep.path} must return 401`);
    }

    // 3. Self-registration with role:'admin' still creates 'viewer'
    const regViewerRes = await fetch(`${url}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'viewer1@example.com',
        password: 'ViewerPassword!123',
        displayName: 'Viewer One',
        role: 'admin',
      }),
    });
    assert.equal(regViewerRes.status, 201);
    const viewerData = await drainJson(regViewerRes);
    assert.equal(viewerData.user.role, 'viewer');
    assert.equal(viewerData.user.status, 'active');
    const viewerCookie = extractSessionCookie(regViewerRes);

    // Register a second viewer for pagination & isolation tests
    const regViewer2Res = await fetch(`${url}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'viewer2@example.com',
        password: 'ViewerPassword!456',
        displayName: 'Viewer Two',
      }),
    });
    assert.equal(regViewer2Res.status, 201);
    const viewer2Data = await drainJson(regViewer2Res);
    const viewer2Cookie = extractSessionCookie(regViewer2Res);

    // 4. Viewer cannot access admin endpoints or promote themselves (403)
    for (const ep of [
      { path: '/api/admin/users', method: 'GET' },
      { path: '/api/admin/audit', method: 'GET' },
      { path: '/api/auth/audit', method: 'GET' },
      { path: `/api/admin/users/${viewerData.user.id}/role`, method: 'PATCH', body: { role: 'operator' } },
    ]) {
      const r = await fetch(`${url}${ep.path}`, {
        method: ep.method,
        headers: {
          Cookie: viewerCookie,
          ...(ep.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: ep.body ? JSON.stringify(ep.body) : undefined,
      });
      await drainJson(r);
      assert.equal(r.status, 403, `Viewer ${ep.method} ${ep.path} must return 403`);
    }

    // 5. Admin signs in and lists users safely (no password_hash or token_hash exposed!)
    const adminLogin = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@gridlens.test', password: 'StrongAdminPassword!2026' }),
    });
    assert.equal(adminLogin.status, 200);
    const adminBody = await drainJson(adminLogin);
    const adminCookie = extractSessionCookie(adminLogin);

    const listRes = await fetch(`${url}/api/admin/users?limit=2&offset=0`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    assert.equal(listText.includes('password_hash'), false);
    assert.equal(listText.includes('scrypt$'), false);
    assert.equal(listText.includes('token_hash'), false);
    const listJson = JSON.parse(listText);
    assert.equal(listJson.total, 3);
    assert.equal(listJson.users.length, 2, 'Pagination limit must be respected');
    assert.deepEqual(listJson.summary, { total: 3, admin: 1, operator: 0, viewer: 2 });

    // Page 2 & role filter
    const page2Res = await fetch(`${url}/api/admin/users?limit=2&offset=2`, { headers: { Cookie: adminCookie } });
    const page2 = await drainJson(page2Res);
    assert.equal(page2.users.length, 1);

    const searchRes = await fetch(`${url}/api/admin/users?search=viewer1&role=viewer&status=active`, {
      headers: { Cookie: adminCookie },
    });
    const searchJson = await drainJson(searchRes);
    assert.equal(searchJson.total, 1);
    assert.equal(searchJson.users[0].email, 'viewer1@example.com');

    // 6. CSRF blocks cross-origin role change
    const csrfBad = await fetch(`${url}/api/admin/users/${viewerData.user.id}/role`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ role: 'operator' }),
    });
    await drainJson(csrfBad);
    assert.equal(csrfBad.status, 403);

    const csrfFetchSite = await fetch(`${url}/api/admin/users/${viewerData.user.id}/role`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ role: 'operator' }),
    });
    await drainJson(csrfFetchSite);
    assert.equal(csrfFetchSite.status, 403);

    // 7. Admin cannot promote anyone to 'admin' (400) or change own role (400)
    const mintAdminRes = await fetch(`${url}/api/admin/users/${viewerData.user.id}/role`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, Origin: `http://${host}` },
      body: JSON.stringify({ role: 'admin' }),
    });
    await drainJson(mintAdminRes);
    assert.equal(mintAdminRes.status, 400);

    const selfChangeRes = await fetch(`${url}/api/admin/users/${adminBody.user.id}/role`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, Origin: `http://${host}` },
      body: JSON.stringify({ role: 'viewer' }),
    });
    await drainJson(selfChangeRes);
    assert.equal(selfChangeRes.status, 400);

    // Insert a second admin directly in DB to verify admin-account protection (403)
    const secondAdminId = 'usr_protected_admin_2';
    app.db.prepare(`
      INSERT INTO users (id, email, display_name, password_hash, role, status, created_at)
      VALUES (?, 'admin2@gridlens.test', 'Admin Two', ?, 'admin', 'active', ?)
    `).run(secondAdminId, hashPassword('AnotherStrongPass!2026'), new Date().toISOString());

    const modifyAdminRes = await fetch(`${url}/api/admin/users/${secondAdminId}/role`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, Origin: `http://${host}` },
      body: JSON.stringify({ role: 'viewer' }),
    });
    await drainJson(modifyAdminRes);
    assert.equal(modifyAdminRes.status, 403);

    // 8. Admin promotes viewer1 -> operator; verify immediate access & audit_log entry
    const promoteRes = await fetch(`${url}/api/admin/users/${viewerData.user.id}/role`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, Origin: `http://${host}` },
      body: JSON.stringify({ role: 'operator' }),
    });
    assert.equal(promoteRes.status, 200);
    const promoted = await drainJson(promoteRes);
    assert.equal(promoted.user.role, 'operator');
    assert.equal(promoted.previousRole, 'viewer');
    assert.equal(promoted.changed, true);

    // Promoted operator can mutate fleet data (201)
    const opTickRes = await fetch(`${url}/api/simulator/tick`, {
      method: 'POST',
      headers: { Cookie: viewerCookie, Origin: `http://${host}` },
    });
    assert.equal(opTickRes.status, 201);
    await drainJson(opTickRes);

    // Operator STILL cannot access admin endpoints (403)
    for (const ep of [
      { path: '/api/admin/users', method: 'GET' },
      { path: '/api/admin/audit', method: 'GET' },
      { path: '/api/auth/audit', method: 'GET' },
      { path: `/api/admin/users/${viewer2Data.user.id}/role`, method: 'PATCH', body: { role: 'operator' } },
    ]) {
      const r = await fetch(`${url}${ep.path}`, {
        method: ep.method,
        headers: {
          Cookie: viewerCookie,
          ...(ep.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: ep.body ? JSON.stringify(ep.body) : undefined,
      });
      await drainJson(r);
      assert.equal(r.status, 403, `Operator ${ep.method} ${ep.path} must return 403`);
    }

    // 9. Admin revokes operator -> viewer; access immediately revoked (403)
    const revokeRes = await fetch(`${url}/api/admin/users/${viewerData.user.id}/role`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, Origin: `http://${host}` },
      body: JSON.stringify({ role: 'viewer' }),
    });
    assert.equal(revokeRes.status, 200);
    const revoked = await drainJson(revokeRes);
    assert.equal(revoked.user.role, 'viewer');
    assert.equal(revoked.previousRole, 'operator');

    const deniedTickRes = await fetch(`${url}/api/simulator/tick`, {
      method: 'POST',
      headers: { Cookie: viewerCookie, Origin: `http://${host}` },
    });
    await drainJson(deniedTickRes);
    assert.equal(deniedTickRes.status, 403);

    // 10. Session isolation intact across role transitions
    const v1Ask = await fetch(`${url}/api/assistant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: viewerCookie, Origin: `http://${host}` },
      body: JSON.stringify({ message: 'VIEWER1_PRIVATE_MSG_999' }),
    });
    assert.equal(v1Ask.status, 200);
    await drainJson(v1Ask);

    const v2HistRes = await fetch(`${url}/api/assistant/history`, { headers: { Cookie: viewer2Cookie } });
    const v2Hist = await drainJson(v2HistRes);
    assert.equal(v2Hist.messages.length, 0);

    // 11. Audit log filtering, pagination, and defensive sensitive-key redaction
    logAudit(app.db, {
      userId: adminBody.user.id,
      action: 'synthetic_redaction_check',
      target: 'security_test',
      details: {
        safeNote: 'kept',
        password: 'MUST_NOT_LEAK_PASSWORD',
        sessionToken: 'MUST_NOT_LEAK_TOKEN',
        nested: { apiKey: 'MUST_NOT_LEAK_KEY', okField: 42 },
      },
      ipAddress: '127.0.0.1',
    });

    const auditFilteredRes = await fetch(`${url}/api/admin/audit?action=admin_role_change&limit=10&offset=0`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(auditFilteredRes.status, 200);
    const auditFiltered = await drainJson(auditFilteredRes);
    assert.equal(auditFiltered.total, 2);
    assert.equal(auditFiltered.entries[0].details.newRole, 'viewer');
    assert.equal(auditFiltered.entries[1].details.newRole, 'operator');
    assert.equal(auditFiltered.entries[0].userEmail, 'admin@gridlens.test');
    assert.ok(auditFiltered.distinctActions.includes('admin_role_change'));
    assert.ok(auditFiltered.distinctActions.includes('user_register'));

    const redactionRes = await fetch(`${url}/api/admin/audit?action=synthetic_redaction_check`, {
      headers: { Cookie: adminCookie },
    });
    const redactionText = await redactionRes.text();
    assert.equal(redactionText.includes('MUST_NOT_LEAK'), false);
    const redactionJson = JSON.parse(redactionText);
    assert.equal(redactionJson.entries[0].details.safeNote, 'kept');
    assert.equal(redactionJson.entries[0].details.nested.okField, 42);

    // Pagination check
    const auditP1 = await drainJson(await fetch(`${url}/api/admin/audit?limit=2&offset=0`, { headers: { Cookie: adminCookie } }));
    const auditP2 = await drainJson(await fetch(`${url}/api/admin/audit?limit=2&offset=2`, { headers: { Cookie: adminCookie } }));
    assert.equal(auditP1.entries.length, 2);
    assert.equal(auditP2.entries.length, 2);
    assert.notEqual(auditP1.entries[0].id, auditP2.entries[0].id);
  } finally {
    await app.close();
    cleanupTempDir(dir);
  }
});

test('admin endpoints stay locked even when AUTH_REQUIRED=false in local dev', async () => {
  const { dir, dbPath } = makeTempDbPath('gridlens-admin-dev');
  const app = createGridLensApp({
    env: { DB_PATH: dbPath, WEATHER_API_ENABLED: 'false', AUTH_REQUIRED: 'false', LOG_LEVEL: 'error' },
    seedHours: 168,
  });
  const { url } = await app.listen(0, '127.0.0.1');
  try {
    for (const p of ['/api/admin/users', '/api/admin/audit', '/api/auth/audit']) {
      const r = await fetch(`${url}${p}`);
      await drainJson(r);
      assert.equal(r.status, 401, `${p} must stay 401 even when AUTH_REQUIRED=false`);
    }
  } finally {
    await app.close();
    cleanupTempDir(dir);
  }
});

test('disabled account cannot authenticate and existing sessions are immediately invalidated', async () => {
  const { dir, dbPath } = makeTempDbPath('gridlens-admin-disabled');
  const app = createGridLensApp({
    env: { DB_PATH: dbPath, NODE_ENV: 'production', WEATHER_API_ENABLED: 'false', LOG_LEVEL: 'error' },
    seedHours: 168,
  });
  const { url } = await app.listen(0, '127.0.0.1');
  try {
    const reg = await fetch(`${url}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'temp@example.com', password: 'TempPassword!123', displayName: 'Temp User' }),
    });
    assert.equal(reg.status, 201);
    const body = await drainJson(reg);
    const cookie = extractSessionCookie(reg);

    // Disable account
    app.db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(body.user.id);

    const meRes = await fetch(`${url}/api/auth/me`, { headers: { Cookie: cookie } });
    const me = await drainJson(meRes);
    assert.equal(me.authenticated, false, 'Disabled user session must be invalidated immediately');

    const loginRes = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'temp@example.com', password: 'TempPassword!123' }),
    });
    await drainJson(loginRes);
    assert.equal(loginRes.status, 403, 'Disabled account must not be able to log in');
  } finally {
    await app.close();
    cleanupTempDir(dir);
  }
});
