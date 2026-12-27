import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '../..');

/**
 * Lightweight .env loader (no external dependency).
 * Does not override environment variables already set by the host process.
 */
export function loadDotEnv(envPath = path.join(REPO_ROOT, '.env')) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function parseNumber(val, fallback, { min = -Infinity, max = Infinity } = {}) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

function parseBool(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return fallback;
}

export function loadConfig(overrides = {}) {
  loadDotEnv();
  const env = { ...process.env, ...overrides };
  const rawDbPath = env.DB_PATH || './data/gridlens.db';
  const dbPath = rawDbPath === ':memory:'
    ? ':memory:'
    : (path.isAbsolute(rawDbPath) ? rawDbPath : path.resolve(REPO_ROOT, rawDbPath));

  const corsRaw = env.CORS_ORIGINS ?? 'http://localhost:5000,http://127.0.0.1:5000';
  const corsOrigins = corsRaw
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  return Object.freeze({
    host: env.HOST || '127.0.0.1',
    port: parseNumber(env.PORT, 5000, { min: 0, max: 65535 }),
    nodeEnv: env.NODE_ENV || 'development',
    dbPath,
    corsOrigins,
    simulationIntervalMs: parseNumber(env.SIMULATION_INTERVAL_MS, 5000, { min: 0, max: 3600000 }),
    site: Object.freeze({
      name: env.SITE_NAME || 'Hyderabad Microgrid Site',
      latitude: parseNumber(env.SITE_LATITUDE, 17.385, { min: -90, max: 90 }),
      longitude: parseNumber(env.SITE_LONGITUDE, 78.4867, { min: -180, max: 180 }),
      timezone: env.SITE_TIMEZONE || 'Asia/Kolkata',
    }),
    weatherApiEnabled: parseBool(env.WEATHER_API_ENABLED, true),
    weatherCacheTtlMs: parseNumber(env.WEATHER_CACHE_TTL_MS, 900000, { min: 60000, max: 86400000 }),
    openaiApiKey: (env.OPENAI_API_KEY || '').trim(),
    openaiModel: (env.OPENAI_MODEL || 'gpt-4o-mini').trim(),
    rateLimitMaxPerMin: parseNumber(env.RATE_LIMIT_MAX_PER_MIN, 60, { min: 5, max: 1000 }),
    authRequired: parseBool(env.AUTH_REQUIRED, (env.NODE_ENV || 'development') === 'production'),
    trustProxy: parseBool(env.TRUST_PROXY, (env.NODE_ENV || 'development') === 'production'),
    sessionTtlDays: parseNumber(env.SESSION_TTL_DAYS, 7, { min: 1, max: 30 }),
    adminEmail: (env.ADMIN_EMAIL || '').trim().toLowerCase(),
    adminPassword: env.ADMIN_PASSWORD || '',
    logLevel: (env.LOG_LEVEL || 'info').toLowerCase(),
    frontendDir: path.join(REPO_ROOT, 'frontend'),
  });
}
