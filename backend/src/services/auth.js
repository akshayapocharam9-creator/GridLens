/**
 * Zero-dependency Production Authentication, Authorization & Audit Service.
 *
 * Security controls:
 *  - Salted scrypt password hashing (`crypto.scryptSync`) + `crypto.timingSafeEqual`.
 *  - 256-bit random opaque session tokens; ONLY SHA-256 hashes stored in SQLite.
 *  - `HttpOnly; SameSite=Lax; Path=/` cookies (+ `Secure` in production / HTTPS).
 *  - Strict CSRF origin verification on cookie-authenticated mutations.
 *  - Self-registration ALWAYS assigns lowest-privilege `'viewer'` role (never escalates).
 *  - Zero hardcoded default passwords; optional admin bootstrap strictly via env vars.
 */

import crypto from 'node:crypto';
import { AppError } from '../http/validate.js';

export const SESSION_COOKIE_NAME = 'gridlens_session';
const SCRYPT_KEYLEN = 64;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) {
    throw new AppError(400, 'INVALID_PASSWORD', 'Password must be between 8 and 200 characters');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function hashSessionToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = '';
      }
    }
  }
  return out;
}

export function extractRawToken(req) {
  const auth = req.headers.authorization;
  if (auth && /^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  return cookies[SESSION_COOKIE_NAME] || null;
}

export function buildSessionCookie(token, { secure = false, maxAgeSec = 7 * 86400 } = {}) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token || '')}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function isHttpsRequest(req, config) {
  if (config?.nodeEnv === 'production') return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return proto === 'https';
}

export function getClientIp(req, config) {
  if (config?.trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      return xff.split(',')[0].trim();
    }
  }
  return req.socket?.remoteAddress || 'unknown';
}

export function validateCsrfOrigin(req) {
  const secFetch = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetch === 'cross-site') {
    throw new AppError(403, 'CSRF_BLOCKED', 'Cross-site state-changing requests are blocked');
  }
  const origin = req.headers.origin;
  if (!origin) return; // Same-origin non-browser clients (no Origin header)
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (!host) return;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const expectedHost = String(host).split(',')[0].trim().toLowerCase();
    if (originHost !== expectedHost) {
      throw new AppError(403, 'CSRF_BLOCKED', 'Request origin does not match application host');
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(403, 'CSRF_BLOCKED', 'Invalid request origin header');
  }
}

export function pruneExpiredSessions(db) {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date().toISOString());
}

export function createSession(db, userId, ttlDays = 7) {
  pruneExpiredSessions(db);
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashSessionToken(rawToken);
  const now = new Date();
  const expires = new Date(now.getTime() + ttlDays * 86_400_000);
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(tokenHash, userId, expires.toISOString(), now.toISOString());
  return { rawToken, expiresAt: expires.toISOString(), maxAgeSec: ttlDays * 86400 };
}

const SENSITIVE_META_KEY_RE = /(password|passwd|secret|token|hash|cookie|authorization|apikey|api_key)/i;

function sanitizeMetadata(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const clean = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (SENSITIVE_META_KEY_RE.test(k)) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      clean[k] = sanitizeMetadata(v);
    } else if (Array.isArray(v)) {
      clean[k] = v.map((item) => (item && typeof item === 'object' ? sanitizeMetadata(item) : item));
    } else {
      clean[k] = v;
    }
  }
  return clean;
}

export function resolveSession(db, req) {
  const rawToken = extractRawToken(req);
  if (!rawToken) return null;
  const tokenHash = hashSessionToken(rawToken);
  const row = db.prepare(`
    SELECT u.id, u.email, u.display_name, u.role, u.status, s.expires_at
    FROM sessions s
    INNER JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(tokenHash);
  if (!row) return null;
  if (row.status && row.status !== 'active') {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  if (Date.parse(row.expires_at) <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    status: row.status || 'active',
    tokenHash,
  };
}

export function destroySession(db, req) {
  const rawToken = extractRawToken(req);
  if (!rawToken) return false;
  const tokenHash = hashSessionToken(rawToken);
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  return true;
}

export function registerUser(db, { email, password, displayName }) {
  const normEmail = String(email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(normEmail) || normEmail.length > 160) {
    throw new AppError(400, 'INVALID_EMAIL', 'Please enter a valid email address');
  }
  const cleanName = String(displayName || normEmail.split('@')[0]).trim().slice(0, 80);
  if (cleanName.length < 2) {
    throw new AppError(400, 'INVALID_NAME', 'Display name must be at least 2 characters');
  }
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normEmail);
  if (existing) {
    throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
  }
  const id = `usr_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const pwHash = hashPassword(password);
  const now = new Date().toISOString();
  // Self-registration ALWAYS creates lowest-privilege 'viewer' (strictly prevents escalation!)
  db.prepare(`
    INSERT INTO users (id, email, display_name, password_hash, role, status, created_at)
    VALUES (?, ?, ?, ?, 'viewer', 'active', ?)
  `).run(id, normEmail, cleanName, pwHash, now);
  return { id, email: normEmail, displayName: cleanName, role: 'viewer', status: 'active', createdAt: now };
}

export function authenticateUser(db, { email, password }) {
  const normEmail = String(email || '').trim().toLowerCase();
  const row = db.prepare('SELECT id, email, display_name, password_hash, role, status FROM users WHERE email = ?').get(normEmail);
  if (!row || !verifyPassword(password, row.password_hash)) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }
  if (row.status && row.status !== 'active') {
    throw new AppError(403, 'ACCOUNT_DISABLED', 'This account is disabled. Contact an administrator.');
  }
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    status: row.status || 'active',
  };
}

export function bootstrapAdminFromEnv(db, config, logger) {
  if (!config.adminEmail || !config.adminPassword) return null;
  if (!EMAIL_RE.test(config.adminEmail)) {
    logger?.warn('admin_bootstrap_skipped', { reason: 'invalid ADMIN_EMAIL format' });
    return null;
  }
  if (config.adminPassword.length < 10) {
    logger?.warn('admin_bootstrap_skipped', { reason: 'ADMIN_PASSWORD must be >= 10 chars' });
    return null;
  }
  const existing = db.prepare('SELECT id, role FROM users WHERE email = ?').get(config.adminEmail);
  if (existing) return existing;
  const id = `usr_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const pwHash = hashPassword(config.adminPassword);
  db.prepare(`
    INSERT INTO users (id, email, display_name, password_hash, role, status, created_at)
    VALUES (?, ?, 'GridLens Administrator', ?, 'admin', 'active', ?)
  `).run(id, config.adminEmail, pwHash, new Date().toISOString());
  logger?.info('admin_account_bootstrapped', { email: config.adminEmail });
  return { id, role: 'admin' };
}

export function logAudit(db, { userId = null, action, target = null, details = {}, ipAddress = null }) {
  try {
    db.prepare(`
      INSERT INTO audit_log (user_id, action, target, details_json, ip_address, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(userId, action, target, JSON.stringify(details), ipAddress, new Date().toISOString());
  } catch {
    // Do not break caller if audit write fails unexpectedly
  }
}

export function enforceMutationAccess(db, req, config, allowedRoles = ['operator', 'admin']) {
  const user = resolveSession(db, req);
  const usingCookie = Boolean(parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]);
  if (usingCookie) {
    validateCsrfOrigin(req);
  }
  if (!config.authRequired) {
    return user; // Dev/local test compatibility mode
  }
  if (!user) {
    throw new AppError(401, 'AUTH_REQUIRED', 'Sign in with an operator or admin account to modify fleet data.');
  }
  if (!allowedRoles.includes(user.role)) {
    throw new AppError(403, 'FORBIDDEN', `Role '${user.role}' cannot perform this action. Required: ${allowedRoles.join(' or ')}.`);
  }
  return user;
}

/**
 * Strict admin-only authorization check. Always enforced regardless of AUTH_REQUIRED
 * (even in local development) and enforces CSRF origin validation on cookie mutations.
 */
export function requireAdminAccess(db, req, { checkCsrf = false } = {}) {
  const usingCookie = Boolean(parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]);
  if (checkCsrf && usingCookie) {
    validateCsrfOrigin(req);
  }
  const user = resolveSession(db, req);
  if (!user) {
    throw new AppError(401, 'AUTH_REQUIRED', 'Sign in with an administrator account to access this resource.');
  }
  if (user.role !== 'admin') {
    throw new AppError(403, 'FORBIDDEN', 'Administrator role is required to access this resource.');
  }
  return user;
}

export function listUsers(db, { search = '', role = 'all', status = 'all', limit = 50, offset = 0 } = {}) {
  const clauses = [];
  const params = [];

  if (role && role !== 'all') {
    clauses.push('role = ?');
    params.push(role);
  }
  if (status && status !== 'all') {
    clauses.push('status = ?');
    params.push(status);
  }
  const q = String(search || '').trim().toLowerCase();
  if (q) {
    clauses.push('(LOWER(email) LIKE ? OR LOWER(display_name) LIKE ? OR LOWER(id) LIKE ?)');
    const like = `%${q}%`;
    params.push(like, like, like);
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM users ${where}`).get(...params).cnt;
  const rows = db.prepare(`
    SELECT id, email, display_name, role, status, created_at, last_login_at
    FROM users
    ${where}
    ORDER BY created_at DESC, id ASC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset);

  const summaryRows = db.prepare('SELECT role, COUNT(*) AS cnt FROM users GROUP BY role').all();
  const roleCounts = { admin: 0, operator: 0, viewer: 0 };
  for (const r of summaryRows) {
    if (roleCounts[r.role] !== undefined) roleCounts[r.role] = r.cnt;
  }

  return {
    users: rows.map((r) => ({
      id: r.id,
      email: r.email,
      displayName: r.display_name,
      role: r.role,
      status: r.status || 'active',
      createdAt: r.created_at,
      lastLoginAt: r.last_login_at || null,
    })),
    total,
    limit,
    offset,
    summary: {
      total: roleCounts.admin + roleCounts.operator + roleCounts.viewer,
      ...roleCounts,
    },
  };
}

export function updateUserRole(db, { actor, targetUserId, newRole }) {
  if (!actor || actor.role !== 'admin') {
    throw new AppError(403, 'FORBIDDEN', 'Administrator role is required to change user roles.');
  }
  // Strictly permit only viewer <-> operator transitions (never mint admins via API)
  if (!['viewer', 'operator'].includes(newRole)) {
    throw new AppError(400, 'INVALID_ROLE', "Role must be either 'viewer' or 'operator'. Admin accounts cannot be assigned through this endpoint.");
  }
  if (actor.id === targetUserId) {
    throw new AppError(400, 'SELF_ROLE_CHANGE', 'Administrators cannot modify their own role.');
  }
  const target = db.prepare('SELECT id, email, display_name, role, status, created_at, last_login_at FROM users WHERE id = ?').get(targetUserId);
  if (!target) {
    throw new AppError(404, 'USER_NOT_FOUND', `User ${targetUserId} not found.`);
  }
  if (target.role === 'admin') {
    throw new AppError(403, 'CANNOT_MODIFY_ADMIN', 'Admin accounts are protected and cannot be modified through this endpoint.');
  }
  const previousRole = target.role;
  if (previousRole !== newRole) {
    db.prepare('UPDATE users SET role = ? WHERE id = ?').run(newRole, targetUserId);
  }
  return {
    changed: previousRole !== newRole,
    previousRole,
    user: {
      id: target.id,
      email: target.email,
      displayName: target.display_name,
      role: newRole,
      status: target.status || 'active',
      createdAt: target.created_at,
      lastLoginAt: target.last_login_at || null,
    },
  };
}

export function listAuditLogs(db, { action = '', userId = '', q = '', from = '', to = '', limit = 25, offset = 0 } = {}) {
  const clauses = [];
  const params = [];

  if (action && action !== 'all') {
    clauses.push('a.action = ?');
    params.push(action);
  }
  if (userId) {
    clauses.push('a.user_id = ?');
    params.push(userId);
  }
  if (from) {
    clauses.push('a.created_at >= ?');
    params.push(from);
  }
  if (to) {
    clauses.push('a.created_at <= ?');
    params.push(to);
  }
  const search = String(q || '').trim().toLowerCase();
  if (search) {
    const like = `%${search}%`;
    clauses.push('(LOWER(a.action) LIKE ? OR LOWER(COALESCE(a.target, \'\')) LIKE ? OR LOWER(COALESCE(u.email, \'\')) LIKE ? OR LOWER(COALESCE(a.details_json, \'\')) LIKE ?)');
    params.push(like, like, like, like);
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM audit_log a
    LEFT JOIN users u ON u.id = a.user_id
    ${where}
  `).get(...params).cnt;

  const rows = db.prepare(`
    SELECT a.id, a.user_id, u.email AS user_email, u.display_name AS user_display_name, u.role AS user_role,
           a.action, a.target, a.details_json, a.ip_address, a.created_at
    FROM audit_log a
    LEFT JOIN users u ON u.id = a.user_id
    ${where}
    ORDER BY a.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset);

  const distinctActions = db.prepare('SELECT DISTINCT action FROM audit_log ORDER BY action ASC').all().map((r) => r.action);

  return {
    entries: rows.map((r) => ({
      id: r.id,
      userId: r.user_id || null,
      userEmail: r.user_email || null,
      userDisplayName: r.user_display_name || null,
      userRole: r.user_role || null,
      action: r.action,
      target: r.target || null,
      details: sanitizeMetadata(r.details_json),
      ipAddress: r.ip_address || null,
      createdAt: r.created_at,
    })),
    total,
    limit,
    offset,
    distinctActions,
  };
}
