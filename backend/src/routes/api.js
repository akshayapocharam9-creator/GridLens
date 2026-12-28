import {
  AppError,
  optionalEnum,
  optionalNumber,
  optionalString,
  parseSafeInt,
  requireEnum,
  requireNumber,
  requireObject,
  requireString,
} from '../http/validate.js';
import { computeFleetOverview, getAssetQualityAudit } from '../services/analytics.js';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../config.js';
import { assessFleetPredictiveMaintenance, computeMultiAssetIntelligence } from '../services/predictiveMaintenance.js';
import { computeFleetCoordinationIntelligence } from '../services/multiAssetAnalytics.js';
import {
  SESSION_COOKIE_NAME,
  authenticateUser,
  buildSessionCookie,
  createSession,
  destroySession,
  enforceMutationAccess,
  getClientIp,
  isHttpsRequest,
  listAuditLogs,
  listUsers,
  logAudit,
  parseCookies,
  registerUser,
  requireAdminAccess,
  resolveSession,
  updateUserRole,
  validateCsrfOrigin,
} from '../services/auth.js';
import { loadRealBenchmarksSummary } from '../services/benchmarksApi.js';
import {
  buildDecisionExplanation,
  getReliabilityOverview,
  getShadowForecastReliability,
  listDriftHistory,
  runAssetDriftMonitor,
} from '../services/reliabilityShadow.js';
import { listForecastRuns } from '../services/weatherStore.js';
import { evaluateReadingFaults, listFaults, summarizeFaults, updateFaultStatus } from '../services/faults.js';
import { runForecastEvaluation } from '../services/forecasting.js';
import { ingestTelemetryBatch, parseCsv } from '../services/ingestion.js';
import { buildExecutiveAuditReport, exportFaultsCsv, exportTelemetryCsv } from '../services/reports.js';
import { runDbStorageOptimization } from '../services/lpOptimizer.js';
import { runStorageSimulation } from '../services/storageOptimizer.js';
import {
  getAssetById,
  getLatestTelemetryByAsset,
  getSettings,
  listAssets,
  queryTelemetry,
  runSimulationTick,
  saveSettings,
} from '../services/telemetry.js';

export function registerApiRoutes(router, { db, config, weatherService, assistantService }) {
  // ---------------- HEALTH & SYSTEM STATUS ----------------
  router.get('/api/health', ({ sendJson }) => {
    const dbCheck = db.prepare('SELECT COUNT(*) AS assets FROM assets').get();
    const telCount = db.prepare('SELECT COUNT(*) AS rows FROM telemetry').get();
    const faultSummary = summarizeFaults(db);
    sendJson(200, {
      status: 'ok',
      service: 'gridlens-backend',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      authRequired: config.authRequired,
      database: { status: 'connected', assets: dbCheck.assets, telemetryRows: telCount.rows },
      aiAssistant: {
        mode: config.openaiApiKey ? 'llm_openai' : 'rule_based_offline',
        model: config.openaiApiKey ? config.openaiModel : 'deterministic-grounding-v1',
        configured: Boolean(config.openaiApiKey),
      },
      weatherApi: { enabled: config.weatherApiEnabled, provider: 'open-meteo' },
      openFaults: faultSummary.open,
    });
  });

  router.get('/api/health/ready', ({ sendJson }) => {
    try {
      const ok = db.prepare('SELECT 1 AS ready').get();
      if (ok?.ready !== 1) throw new Error('DB probe returned unexpected result');
      sendJson(200, {
        status: 'ready',
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime()),
      });
    } catch {
      sendJson(503, { status: 'not_ready', timestamp: new Date().toISOString() });
    }
  });

  // ---------------- AUTHENTICATION & ACCOUNTS ----------------
  router.get('/api/auth/me', ({ req, sendJson }) => {
    const user = resolveSession(db, req);
    sendJson(200, {
      authenticated: Boolean(user),
      user: user ? { id: user.id, email: user.email, displayName: user.displayName, role: user.role } : null,
      authRequired: config.authRequired,
      demoMode: !user,
    });
  });

  router.post(
    '/api/auth/register',
    ({ req, body, sendJson }) => {
      if (parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]) {
        validateCsrfOrigin(req);
      }
      const p = requireObject(body);
      const user = registerUser(db, {
        email: p.email,
        password: p.password,
        displayName: p.displayName,
      });
      const session = createSession(db, user.id, config.sessionTtlDays);
      const cookie = buildSessionCookie(session.rawToken, {
        secure: isHttpsRequest(req, config),
        maxAgeSec: session.maxAgeSec,
      });
      logAudit(db, {
        userId: user.id,
        action: 'user_register',
        target: user.id,
        details: { role: user.role },
        ipAddress: getClientIp(req, config),
      });
      sendJson(201, { user }, { 'Set-Cookie': cookie });
    },
    { rateLimit: true }
  );

  router.post(
    '/api/auth/login',
    ({ req, body, sendJson }) => {
      if (parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]) {
        validateCsrfOrigin(req);
      }
      const p = requireObject(body);
      const user = authenticateUser(db, { email: p.email, password: p.password });
      const session = createSession(db, user.id, config.sessionTtlDays);
      const cookie = buildSessionCookie(session.rawToken, {
        secure: isHttpsRequest(req, config),
        maxAgeSec: session.maxAgeSec,
      });
      logAudit(db, {
        userId: user.id,
        action: 'user_login',
        target: user.id,
        details: { role: user.role },
        ipAddress: getClientIp(req, config),
      });
      sendJson(200, { user }, { 'Set-Cookie': cookie });
    },
    { rateLimit: true }
  );

  router.post('/api/auth/logout', ({ req, sendJson }) => {
    if (parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]) {
      validateCsrfOrigin(req);
    }
    const user = resolveSession(db, req);
    destroySession(db, req);
    if (user) {
      logAudit(db, {
        userId: user.id,
        action: 'user_logout',
        target: user.id,
        ipAddress: getClientIp(req, config),
      });
    }
    const cookie = buildSessionCookie('', {
      secure: isHttpsRequest(req, config),
      maxAgeSec: 0,
    });
    sendJson(200, { ok: true }, { 'Set-Cookie': cookie });
  });

  router.get('/api/auth/audit', ({ req, query, sendJson }) => {
    requireAdminAccess(db, req);
    const limit = parseSafeInt(query.limit, 50, { min: 1, max: 100 });
    const offset = parseSafeInt(query.offset, 0, { min: 0, max: 100000 });
    const result = listAuditLogs(db, {
      action: optionalString(query.action, 'action', { maxLen: 80 }) || '',
      userId: optionalString(query.userId, 'userId', { maxLen: 64 }) || '',
      q: optionalString(query.q, 'q', { maxLen: 120 }) || '',
      from: optionalString(query.from, 'from', { maxLen: 40 }) || '',
      to: optionalString(query.to, 'to', { maxLen: 40 }) || '',
      limit,
      offset,
    });
    sendJson(200, result);
  });

  // ---------------- ADMINISTRATION (STRICTLY ADMIN-ONLY) ----------------
  router.get('/api/admin/users', ({ req, query, sendJson }) => {
    requireAdminAccess(db, req);
    const limit = parseSafeInt(query.limit, 25, { min: 1, max: 100 });
    const offset = parseSafeInt(query.offset, 0, { min: 0, max: 100000 });
    const role = optionalEnum(query.role, 'role', ['all', 'admin', 'operator', 'viewer'], 'all');
    const status = optionalEnum(query.status, 'status', ['all', 'active', 'disabled'], 'all');
    const search = optionalString(query.search, 'search', { maxLen: 120 }) || '';
    sendJson(200, listUsers(db, { search, role, status, limit, offset }));
  });

  router.patch(
    '/api/admin/users/:id/role',
    ({ req, params, body, sendJson }) => {
      const actor = requireAdminAccess(db, req, { checkCsrf: true });
      const targetUserId = requireString(params.id, 'id', { maxLen: 64 });
      const p = requireObject(body);
      const newRole = requireEnum(p.role, 'role', ['viewer', 'operator']);
      const result = updateUserRole(db, { actor, targetUserId, newRole });
      if (result.changed) {
        logAudit(db, {
          userId: actor.id,
          action: 'admin_role_change',
          target: targetUserId,
          details: {
            targetEmail: result.user.email,
            previousRole: result.previousRole,
            newRole: result.user.role,
          },
          ipAddress: getClientIp(req, config),
        });
      }
      sendJson(200, { user: result.user, previousRole: result.previousRole, changed: result.changed });
    },
    { rateLimit: true }
  );

  router.get('/api/admin/audit', ({ req, query, sendJson }) => {
    requireAdminAccess(db, req);
    const limit = parseSafeInt(query.limit, 25, { min: 1, max: 100 });
    const offset = parseSafeInt(query.offset, 0, { min: 0, max: 100000 });
    const result = listAuditLogs(db, {
      action: optionalString(query.action, 'action', { maxLen: 80 }) || '',
      userId: optionalString(query.userId, 'userId', { maxLen: 64 }) || '',
      q: optionalString(query.q, 'q', { maxLen: 120 }) || '',
      from: optionalString(query.from, 'from', { maxLen: 40 }) || '',
      to: optionalString(query.to, 'to', { maxLen: 40 }) || '',
      limit,
      offset,
    });
    sendJson(200, result);
  });

  // ---------------- FLEET OVERVIEW ----------------
  router.get('/api/overview', ({ query, sendJson }) => {
    const windowHours = parseSafeInt(query.hours, 168, { min: 12, max: 720 });
    sendJson(200, computeFleetOverview(db, { windowHours }));
  });

  // ---------------- ASSETS & TELEMETRY ----------------
  router.get('/api/assets', ({ sendJson }) => {
    const assets = listAssets(db);
    const latestMap = getLatestTelemetryByAsset(db);
    const enriched = assets.map((a) => ({
      ...a,
      latest: latestMap.get(a.id) || null,
      openFaults: db.prepare('SELECT COUNT(*) AS cnt FROM faults WHERE asset_id = ? AND status = ?').get(a.id, 'open').cnt,
    }));
    sendJson(200, { assets: enriched });
  });

  router.get('/api/assets/:id', ({ params, sendJson }) => {
    const asset = getAssetById(db, params.id);
    if (!asset) throw new AppError(404, 'ASSET_NOT_FOUND', `Asset ${params.id} not found`);
    const latestMap = getLatestTelemetryByAsset(db);
    const qualityAudit = getAssetQualityAudit(db, asset.id);
    const faults = listFaults(db, { assetId: asset.id, limit: 20 });
    sendJson(200, { asset, latest: latestMap.get(asset.id) || null, qualityAudit, faults });
  });

  router.get('/api/telemetry', ({ query, sendJson }) => {
    const assetId = query.assetId ? String(query.assetId) : null;
    if (assetId && !getAssetById(db, assetId)) {
      throw new AppError(404, 'ASSET_NOT_FOUND', `Asset ${assetId} not found`);
    }
    const limit = parseSafeInt(query.limit, 240, { min: 1, max: 2000 });
    const rows = queryTelemetry(db, {
      assetId,
      from: query.from || null,
      to: query.to || null,
      limit,
    });
    sendJson(200, { count: rows.length, rows });
  });

  // Live IoT Ingestion (single reading or batch JSON from MQTT gateway / edge node)
  router.post(
    '/api/telemetry/ingest',
    ({ req, body, sendJson }) => {
      const actor = enforceMutationAccess(db, req, config, ['operator', 'admin']);
      const payload = requireObject(body, 'body');
      const assetId = requireString(payload.assetId, 'assetId', { maxLen: 64 });
      const asset = getAssetById(db, assetId);
      if (!asset) throw new AppError(404, 'ASSET_NOT_FOUND', `Asset ${assetId} not found`);
      const source = optionalEnum(payload.source, 'source', ['live_iot', 'user_upload', 'simulated_iot'], 'live_iot');
      const records = Array.isArray(payload.records) ? payload.records : (payload.reading ? [payload.reading] : null);
      if (!records) {
        throw new AppError(400, 'INVALID_INPUT', 'Provide either `reading` object or `records` array');
      }
      const report = ingestTelemetryBatch(db, asset, records, {
        source,
        filename: optionalString(payload.filename, 'filename', { maxLen: 120 }),
      });

      // Evaluate fault rules on newly inserted latest readings
      const latestMap = getLatestTelemetryByAsset(db);
      const latest = latestMap.get(asset.id);
      let faultsTriggered = 0;
      if (latest) {
        faultsTriggered = evaluateReadingFaults(db, asset, latest, getSettings(db).alerts);
      }
      logAudit(db, {
        userId: actor?.id || null,
        action: 'telemetry_ingest',
        target: asset.id,
        details: { source, inserted: report.rowsInserted, duplicates: report.rowsDuplicate, faultsTriggered },
        ipAddress: getClientIp(req, config),
      });
      sendJson(201, { report, faultsTriggered });
    },
    { rateLimit: true, maxBodyBytes: 4 * 1024 * 1024 }
  );

  // CSV Telemetry Upload (raw CSV body or JSON { assetId, csv, filename })
  router.post(
    '/api/telemetry/upload-csv',
    ({ req, body, rawBody, query, sendJson }) => {
      const actor = enforceMutationAccess(db, req, config, ['operator', 'admin']);
      let assetId;
      let csvText;
      let filename = null;
      if (body && typeof body === 'object') {
        assetId = requireString(body.assetId, 'assetId', { maxLen: 64 });
        csvText = requireString(body.csv, 'csv', { minLen: 1, maxLen: 4 * 1024 * 1024 });
        filename = optionalString(body.filename, 'filename', { maxLen: 120, fallback: 'upload.csv' });
      } else {
        assetId = requireString(query.assetId, 'assetId', { maxLen: 64 });
        csvText = rawBody;
        filename = optionalString(query.filename, 'filename', { maxLen: 120, fallback: 'upload.csv' });
      }

      const asset = getAssetById(db, assetId);
      if (!asset) throw new AppError(404, 'ASSET_NOT_FOUND', `Asset ${assetId} not found`);

      const records = parseCsv(csvText);
      const report = ingestTelemetryBatch(db, asset, records, { source: 'user_upload', filename });
      logAudit(db, {
        userId: actor?.id || null,
        action: 'telemetry_upload_csv',
        target: asset.id,
        details: { filename, inserted: report.rowsInserted, rejected: report.rowsRejected },
        ipAddress: getClientIp(req, config),
      });
      sendJson(201, { report });
    },
    { rateLimit: true, maxBodyBytes: 5 * 1024 * 1024 }
  );

  router.get('/api/ingestion/runs', ({ sendJson }) => {
    const runs = db.prepare('SELECT id, asset_id, filename, source, rows_received, rows_inserted, rows_duplicate, rows_imputed, rows_suspect, rows_rejected, created_at FROM ingestion_runs ORDER BY id DESC LIMIT 25').all();
    sendJson(200, { runs });
  });

  // Trigger a single physics-continuous IoT simulator tick on demand
  router.post(
    '/api/simulator/tick',
    ({ req, sendJson }) => {
      const actor = enforceMutationAccess(db, req, config, ['operator', 'admin']);
      const latestRow = db.prepare('SELECT MAX(ts) AS max_ts FROM telemetry').get();
      const baseMs = latestRow?.max_ts ? Date.parse(latestRow.max_ts) + 300_000 : Date.now();
      const generated = runSimulationTick(db, {
        timestampMs: baseMs,
        dtHours: 1 / 12,
        evaluateFaults: evaluateReadingFaults,
      });
      logAudit(db, {
        userId: actor?.id || null,
        action: 'simulator_tick',
        target: 'fleet',
        details: { assetsUpdated: generated.length, timestamp: new Date(baseMs).toISOString() },
        ipAddress: getClientIp(req, config),
      });
      sendJson(201, {
        timestamp: new Date(baseMs).toISOString(),
        source: 'simulated_iot',
        assetsUpdated: generated.length,
      });
    },
    { rateLimit: true }
  );

  // ---------------- WEATHER ----------------
  router.get('/api/weather', async ({ query, sendJson }) => {
    const settings = getSettings(db);
    const lat = optionalNumber(query.lat, 'lat', { min: -90, max: 90, fallback: settings.site.latitude });
    const lon = optionalNumber(query.lon, 'lon', { min: -180, max: 180, fallback: settings.site.longitude });
    const hours = parseSafeInt(query.hours, 48, { min: 6, max: 120 });
    const weather = await weatherService.getWeather({ latitude: lat, longitude: lon, hours });
    sendJson(200, weather);
  });

  // Read-only metadata listing of persisted immutable NWP forecast runs
  router.get('/api/weather/runs', ({ query, sendJson }) => {
    const siteId = query.siteId ? optionalString(query.siteId, 'siteId', { maxLen: 64 }) : null;
    const model = query.model ? optionalString(query.model, 'model', { maxLen: 64 }) : null;
    const limit = parseSafeInt(query.limit, 50, { min: 1, max: 200 });
    sendJson(200, { runs: listForecastRuns(db, { siteId, model, limit }) });
  });

  // ---------------- REAL-WORLD BENCHMARKS (READ-ONLY) ----------------
  router.get('/api/benchmarks', ({ sendJson }) => {
    sendJson(200, loadRealBenchmarksSummary());
  });

  // ---------------- PHASE 8–10: PREDICTIVE MAINTENANCE, MULTI-ASSET & BATCH 2 INTELLIGENCE (ADVISORY ONLY) ----------------
  const jsonArtifactCache = new Map();
  function readCachedJson(relPath) {
    const full = path.join(REPO_ROOT, relPath);
    try {
      const stat = fs.statSync(full);
      const cached = jsonArtifactCache.get(full);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.data;
      }
      const data = JSON.parse(fs.readFileSync(full, 'utf8'));
      jsonArtifactCache.set(full, { mtimeMs: stat.mtimeMs, size: stat.size, data });
      return data;
    } catch {
      jsonArtifactCache.delete(full);
      return null;
    }
  }

  function loadPhase8Json() {
    return readCachedJson('data/benchmarks/phase8_forecast_pdm_results.json');
  }

  router.get('/api/intelligence/maintenance', ({ query, sendJson }) => {
    const windowHours = parseSafeInt(query.hours, 168, { min: 24, max: 720 });
    const pdm = assessFleetPredictiveMaintenance(db, { windowHours });
    const multiAsset = computeMultiAssetIntelligence(db, { windowHours });
    const p8 = loadPhase8Json();
    sendJson(200, {
      advisoryOnly: true,
      isVerifiedFailurePrediction: false,
      predictiveMaintenance: pdm,
      multiAsset,
      kelmarshScadaValidation: p8?.wind?.scadaPredictiveMaintenance || null,
    });
  });

  router.get('/api/intelligence/forecast-benchmarks', ({ sendJson }) => {
    const p8 = loadPhase8Json();
    if (!p8) {
      sendJson(404, { error: { code: 'BENCHMARK_UNAVAILABLE', message: 'Phase 8 benchmark artifact not found' } });
      return;
    }
    sendJson(200, {
      schemaVersion: p8.schemaVersion,
      phase: p8.phase,
      generatedAt: p8.generatedAt,
      rawDataExposed: false,
      autoPromoted: false,
      wind: {
        siteId: p8.wind.siteId,
        doi: p8.wind.doi,
        ratedCapacityKw: p8.wind.ratedCapacityKw,
        horizons: p8.wind.horizons,
      },
      solar: p8.solar,
    });
  });

  router.get('/api/intelligence/phase8b', ({ sendJson }) => {
    const p8b = readCachedJson('data/benchmarks/phase8b_aci_dispatch_results.json');
    if (!p8b) {
      sendJson(404, { error: { code: 'BENCHMARK_UNAVAILABLE', message: 'Phase 8B benchmark artifact not found' } });
      return;
    }
    sendJson(200, { ...p8b, rawDataExposed: false });
  });

  router.get('/api/intelligence/batch2', ({ query, sendJson }) => {
    const windowHours = parseSafeInt(query.hours, 168, { min: 24, max: 720 });
    const b2 = readCachedJson('data/benchmarks/batch2_unified_results.json');
    const fleetCoordination = computeFleetCoordinationIntelligence(db, { windowHours });
    if (!b2) {
      sendJson(404, { error: { code: 'BENCHMARK_UNAVAILABLE', message: 'Batch 2 benchmark artifact not found' } });
      return;
    }
    sendJson(200, {
      ...b2,
      rawDataExposed: false,
      advisoryOnly: true,
      isVerifiedFailurePrediction: false,
      liveFleetCoordination: fleetCoordination,
    });
  });

  // ---------------- PHASE 6D STAGE 2G: RELIABILITY & SHADOW MONITORING (ADVISORY ONLY) ----------------
  router.get('/api/reliability/overview', ({ sendJson }) => {
    sendJson(200, getReliabilityOverview(db));
  });

  router.get('/api/reliability/drift', ({ req, query, sendJson }) => {
    const assetId = requireString(query.assetId || 'PV-NORTH-01', 'assetId', { maxLen: 64 });
    const normalization = optionalEnum(
      query.normalization,
      'normalization',
      ['standardized_baseline', 'capacity_normalized', 'robust_rolling_mad', 'adaptive_regime_standardized'],
      'standardized_baseline'
    );
    const windowHours = parseSafeInt(query.windowHours, 72, { min: 24, max: 720 });
    const baselineHours = parseSafeInt(query.baselineHours, 96, { min: 24, max: 720 });
    const persist = query.persist === 'true' || query.persist === '1';
    if (persist) {
      const actor = enforceMutationAccess(db, req, config, ['operator', 'admin']);
      logAudit(db, {
        userId: actor?.id || null,
        action: 'reliability_drift_persist',
        target: assetId,
        details: { normalization },
        ipAddress: getClientIp(req, config),
      });
    }
    sendJson(200, runAssetDriftMonitor(db, { assetId, normalization, windowHours, baselineHours, persist }));
  });

  router.get('/api/reliability/drift/history', ({ query, sendJson }) => {
    const assetId = query.assetId ? optionalString(query.assetId, 'assetId', { maxLen: 64 }) : null;
    if (assetId && !getAssetById(db, assetId)) {
      throw new AppError(404, 'ASSET_NOT_FOUND', `Asset ${assetId} not found`);
    }
    const limit = parseSafeInt(query.limit, 25, { min: 1, max: 100 });
    sendJson(200, listDriftHistory(db, { assetId, limit }));
  });

  router.get('/api/reliability/shadow', ({ req, query, sendJson }) => {
    const assetId = requireString(query.assetId || 'PV-NORTH-01', 'assetId', { maxLen: 64 });
    const targetCoverage = optionalNumber(query.targetCoverage, 'targetCoverage', { min: 0.5, max: 0.99, fallback: 0.90 });
    const persist = query.persist === 'true' || query.persist === '1';
    if (persist) {
      const actor = enforceMutationAccess(db, req, config, ['operator', 'admin']);
      logAudit(db, {
        userId: actor?.id || null,
        action: 'reliability_shadow_persist',
        target: assetId,
        details: { targetCoverage },
        ipAddress: getClientIp(req, config),
      });
    }
    sendJson(200, getShadowForecastReliability(db, { assetId, targetCoverage, persist }));
  });

  router.post(
    '/api/reliability/explain',
    ({ body, sendJson }) => {
      const p = body ? requireObject(body, 'body') : {};
      sendJson(200, buildDecisionExplanation(db, {
        timestamp: optionalString(p.timestamp, 'timestamp', { maxLen: 40 }),
        modelUsed: optionalString(p.modelUsed, 'modelUsed', { maxLen: 80, fallback: 'seasonal_naive_24h' }),
        batterySocPct: optionalNumber(p.batterySocPct, 'batterySocPct', { min: 0, max: 100 }),
        maxPowerKw: optionalNumber(p.maxPowerKw, 'maxPowerKw', { min: 1, max: 5000 }),
        exportCapKw: optionalNumber(p.exportCapKw, 'exportCapKw', { min: 1, max: 10000 }),
        forecastGenKw: optionalNumber(p.forecastGenKw, 'forecastGenKw', { min: 0, max: 10000 }),
        forecastLoadKw: optionalNumber(p.forecastLoadKw, 'forecastLoadKw', { min: 0, max: 10000 }),
        aciRadiusKw: optionalNumber(p.aciRadiusKw, 'aciRadiusKw', { min: 0, max: 10000 }),
        decisionKw: optionalNumber(p.decisionKw, 'decisionKw', { min: -5000, max: 5000 }),
      }));
    },
    { rateLimit: true }
  );

  // ---------------- AI FORECASTING ----------------
  router.get('/api/forecast', async ({ query, sendJson }) => {
    const assetId = requireString(query.assetId || 'PV-NORTH-01', 'assetId', { maxLen: 64 });
    const trainRatio = optionalNumber(query.trainRatio, 'trainRatio', { min: 0.55, max: 0.85, fallback: 0.75 });
    const ridgeLambda = optionalNumber(query.lambda, 'lambda', { min: 0.01, max: 100, fallback: 1.5 });
    const settings = getSettings(db);
    const weather = await weatherService.getWeather({
      latitude: settings.site.latitude,
      longitude: settings.site.longitude,
      hours: 24,
    });
    const evaluation = runForecastEvaluation(db, {
      assetId,
      trainRatio,
      ridgeLambda,
      futureWeather: weather.hourly || [],
    });
    sendJson(200, {
      ...evaluation,
      weatherContext: {
        source: weather.source,
        fetchedAt: weather.fetchedAt || null,
        fallbackReason: weather.fallbackReason,
        location: weather.location,
        isActualNwpForecast: weather.source === 'live_weather_open_meteo',
      },
    });
  });

  // ---------------- BATTERY STORAGE & DISPATCH OPTIMIZER ----------------
  router.post('/api/storage/simulate', ({ body, sendJson }) => {
    const p = body ? requireObject(body) : {};
    const result = runStorageSimulation(db, {
      windowHours: optionalNumber(p.windowHours, 'windowHours', { min: 24, max: 720, fallback: 168 }),
      batteryCapacityKwh: optionalNumber(p.batteryCapacityKwh, 'batteryCapacityKwh', { min: 10, max: 2000, fallback: 120 }),
      maxPowerKw: optionalNumber(p.maxPowerKw, 'maxPowerKw', { min: 5, max: 1000, fallback: 40 }),
      minSocPct: optionalNumber(p.minSocPct, 'minSocPct', { min: 5, max: 45, fallback: 15 }),
      maxSocPct: optionalNumber(p.maxSocPct, 'maxSocPct', { min: 55, max: 100, fallback: 95 }),
      initialSocPct: optionalNumber(p.initialSocPct, 'initialSocPct', { min: 5, max: 100, fallback: 55 }),
      roundTripEfficiencyPct: optionalNumber(p.roundTripEfficiencyPct, 'roundTripEfficiencyPct', { min: 70, max: 98, fallback: 90 }),
      peakShaveTargetKw: p.peakShaveTargetKw === null || p.peakShaveTargetKw === '' || p.peakShaveTargetKw === undefined
        ? null
        : requireNumber(p.peakShaveTargetKw, 'peakShaveTargetKw', { min: 5, max: 500 }),
      tariffMode: optionalEnum(p.tariffMode, 'tariffMode', ['flat', 'tou'], 'tou'),
      enableOffPeakCharge: p.enableOffPeakCharge === undefined ? true : Boolean(p.enableOffPeakCharge),
      capexPerKwh: optionalNumber(p.capexPerKwh, 'capexPerKwh', { min: 5000, max: 100000, fallback: 26000 }),
    });
    sendJson(200, result);
  });

  // Forecast-aware 24h rolling-horizon LP/MILP battery dispatch optimization (HiGHS WASM)
  router.post('/api/storage/optimize', async ({ body, sendJson }) => {
    const p = body ? requireObject(body) : {};
    const result = await runDbStorageOptimization(db, {
      windowHours: optionalNumber(p.windowHours, 'windowHours', { min: 24, max: 168, fallback: 72 }),
      horizonHours: optionalNumber(p.horizonHours, 'horizonHours', { min: 6, max: 48, fallback: 24 }),
      batteryCapacityKwh: optionalNumber(p.batteryCapacityKwh, 'batteryCapacityKwh', { min: 10, max: 2000, fallback: 120 }),
      maxPowerKw: optionalNumber(p.maxPowerKw, 'maxPowerKw', { min: 5, max: 1000, fallback: 40 }),
      minSocPct: optionalNumber(p.minSocPct, 'minSocPct', { min: 5, max: 45, fallback: 15 }),
      maxSocPct: optionalNumber(p.maxSocPct, 'maxSocPct', { min: 55, max: 100, fallback: 95 }),
      initialSocPct: optionalNumber(p.initialSocPct, 'initialSocPct', { min: 5, max: 100, fallback: 55 }),
      terminalSocTargetPct: p.terminalSocTargetPct === null || p.terminalSocTargetPct === '' || p.terminalSocTargetPct === undefined
        ? null
        : requireNumber(p.terminalSocTargetPct, 'terminalSocTargetPct', { min: 5, max: 100 }),
      roundTripEfficiencyPct: optionalNumber(p.roundTripEfficiencyPct, 'roundTripEfficiencyPct', { min: 70, max: 98, fallback: 90 }),
      tariffMode: optionalEnum(p.tariffMode, 'tariffMode', ['flat', 'tou'], 'tou'),
      exportTariffPerKwh: optionalNumber(p.exportTariffPerKwh, 'exportTariffPerKwh', { min: 0, max: 50, fallback: 0 }),
      degradationCostPerKwh: optionalNumber(p.degradationCostPerKwh, 'degradationCostPerKwh', { min: 0, max: 50, fallback: 1.0 }),
      curtailmentPenaltyPerKwh: optionalNumber(p.curtailmentPenaltyPerKwh, 'curtailmentPenaltyPerKwh', { min: 0, max: 50, fallback: 0.5 }),
      maxGridImportKw: p.maxGridImportKw === null || p.maxGridImportKw === '' || p.maxGridImportKw === undefined
        ? null
        : requireNumber(p.maxGridImportKw, 'maxGridImportKw', { min: 10, max: 5000 }),
      maxGridExportKw: p.maxGridExportKw === null || p.maxGridExportKw === '' || p.maxGridExportKw === undefined
        ? null
        : requireNumber(p.maxGridExportKw, 'maxGridExportKw', { min: 0, max: 5000 }),
      reserveEnergyKwh: optionalNumber(p.reserveEnergyKwh, 'reserveEnergyKwh', { min: 0, max: 800, fallback: 0 }),
      enforceNoSimultaneous: p.enforceNoSimultaneous === undefined ? true : Boolean(p.enforceNoSimultaneous),
      enableSymmetricSafetyGuard: p.enableSymmetricSafetyGuard === undefined ? false : Boolean(p.enableSymmetricSafetyGuard),
      siteId: optionalString(p.siteId, 'siteId', { maxLen: 64, fallback: 'default_site' }),
      nwpModel: optionalString(p.nwpModel, 'nwpModel', { maxLen: 64 }),
      maxForecastAgeHours: optionalNumber(p.maxForecastAgeHours, 'maxForecastAgeHours', { min: 1, max: 720, fallback: 48 }),
      maxSiteDistanceKm: optionalNumber(p.maxSiteDistanceKm, 'maxSiteDistanceKm', { min: 1, max: 500, fallback: 50 }),
      siteLatitude: p.siteLatitude === null || p.siteLatitude === '' || p.siteLatitude === undefined
        ? undefined
        : (p.siteLatitude === 'none' ? null : requireNumber(p.siteLatitude, 'siteLatitude', { min: -90, max: 90 })),
      siteLongitude: p.siteLongitude === null || p.siteLongitude === '' || p.siteLongitude === undefined
        ? undefined
        : (p.siteLongitude === 'none' ? null : requireNumber(p.siteLongitude, 'siteLongitude', { min: -180, max: 180 })),
    });
    sendJson(200, result);
  });

  // ---------------- FAULTS & MAINTENANCE ----------------
  router.get('/api/faults', ({ query, sendJson }) => {
    const status = optionalEnum(query.status, 'status', ['all', 'open', 'acknowledged', 'resolved'], 'all');
    const severity = optionalEnum(query.severity, 'severity', ['all', 'info', 'warning', 'critical'], 'all');
    const assetId = query.assetId ? String(query.assetId) : 'all';
    const limit = parseSafeInt(query.limit, 100, { min: 1, max: 500 });
    sendJson(200, {
      summary: summarizeFaults(db),
      faults: listFaults(db, { status, severity, assetId, limit }),
    });
  });

  router.patch('/api/faults/:id', ({ req, params, body, sendJson }) => {
    const actor = enforceMutationAccess(db, req, config, ['operator', 'admin']);
    const id = Number.parseInt(params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      throw new AppError(400, 'INVALID_ID', 'Fault ID must be a positive integer');
    }
    const p = requireObject(body);
    const status = requireEnum(p.status, 'status', ['open', 'acknowledged', 'resolved']);
    const note = optionalString(p.note, 'note', { maxLen: 500 });
    const updated = updateFaultStatus(db, id, { status, note });
    if (!updated) throw new AppError(404, 'FAULT_NOT_FOUND', `Fault ${id} not found`);
    logAudit(db, {
      userId: actor?.id || null,
      action: 'fault_update',
      target: String(id),
      details: { status },
      ipAddress: getClientIp(req, config),
    });
    sendJson(200, { fault: updated, summary: summarizeFaults(db) });
  });

  // ---------------- GROUNDED AI ASSISTANT ----------------
  router.get('/api/assistant/history', ({ req, sendJson }) => {
    const user = resolveSession(db, req);
    sendJson(200, {
      mode: config.openaiApiKey ? 'llm_openai' : 'rule_based_offline',
      scoped: user ? 'user' : 'guest',
      messages: assistantService.history(db, 40, user?.id || null),
    });
  });

  async function handleAssistantAsk({ req, body, sendJson }) {
    if (parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]) {
      validateCsrfOrigin(req);
    }
    const user = resolveSession(db, req);
    const p = requireObject(body);
    const message = requireString(p.message, 'message', { minLen: 1, maxLen: 1000 });
    const result = await assistantService.ask({ db, message, userId: user?.id || null });
    sendJson(200, result);
  }

  router.post('/api/assistant', handleAssistantAsk, { rateLimit: true });
  // Backwards-compatibility shim preserving the original SIP frontend contract (`POST /ai`)
  router.post('/ai', handleAssistantAsk, { rateLimit: true });

  // ---------------- SETTINGS ----------------
  router.get('/api/settings', ({ sendJson }) => {
    sendJson(200, { settings: getSettings(db) });
  });

  router.patch('/api/settings', ({ req, body, sendJson }) => {
    const actor = enforceMutationAccess(db, req, config, ['operator', 'admin']);
    const p = requireObject(body);
    const patch = {};
    if (p.flatTariffPerKwh !== undefined) patch.flatTariffPerKwh = requireNumber(p.flatTariffPerKwh, 'flatTariffPerKwh', { min: 0.1, max: 100 });
    if (p.touPeakRatePerKwh !== undefined) patch.touPeakRatePerKwh = requireNumber(p.touPeakRatePerKwh, 'touPeakRatePerKwh', { min: 0.1, max: 150 });
    if (p.touShoulderRatePerKwh !== undefined) patch.touShoulderRatePerKwh = requireNumber(p.touShoulderRatePerKwh, 'touShoulderRatePerKwh', { min: 0.1, max: 150 });
    if (p.touOffPeakRatePerKwh !== undefined) patch.touOffPeakRatePerKwh = requireNumber(p.touOffPeakRatePerKwh, 'touOffPeakRatePerKwh', { min: 0.1, max: 150 });
    if (p.demandChargePerKwMonth !== undefined) patch.demandChargePerKwMonth = requireNumber(p.demandChargePerKwMonth, 'demandChargePerKwMonth', { min: 0, max: 5000 });
    if (p.gridEmissionFactorKgPerKwh !== undefined) patch.gridEmissionFactorKgPerKwh = requireNumber(p.gridEmissionFactorKgPerKwh, 'gridEmissionFactorKgPerKwh', { min: 0, max: 2.0 });
    if (p.currency !== undefined) patch.currency = optionalEnum(p.currency, 'currency', ['INR', 'USD', 'EUR'], 'INR');
    if (p.currencySymbol !== undefined) patch.currencySymbol = requireString(p.currencySymbol, 'currencySymbol', { maxLen: 5 });

    if (p.alerts && typeof p.alerts === 'object') {
      patch.alerts = {};
      if (p.alerts.batteryLowSocPct !== undefined) patch.alerts.batteryLowSocPct = requireNumber(p.alerts.batteryLowSocPct, 'batteryLowSocPct', { min: 10, max: 60 });
      if (p.alerts.batteryCriticalSocPct !== undefined) patch.alerts.batteryCriticalSocPct = requireNumber(p.alerts.batteryCriticalSocPct, 'batteryCriticalSocPct', { min: 5, max: 40 });
      if (p.alerts.batteryHighTempC !== undefined) patch.alerts.batteryHighTempC = requireNumber(p.alerts.batteryHighTempC, 'batteryHighTempC', { min: 25, max: 65 });
      if (p.alerts.pvUnderperformancePct !== undefined) patch.alerts.pvUnderperformancePct = requireNumber(p.alerts.pvUnderperformancePct, 'pvUnderperformancePct', { min: 5, max: 60 });
      if (p.alerts.windUnderperformancePct !== undefined) patch.alerts.windUnderperformancePct = requireNumber(p.alerts.windUnderperformancePct, 'windUnderperformancePct', { min: 5, max: 60 });
      if (p.alerts.gridHighLoadPct !== undefined) patch.alerts.gridHighLoadPct = requireNumber(p.alerts.gridHighLoadPct, 'gridHighLoadPct', { min: 40, max: 100 });
    }

    if (p.site && typeof p.site === 'object') {
      patch.site = {};
      if (p.site.name !== undefined) patch.site.name = requireString(p.site.name, 'site.name', { maxLen: 120 });
      if (p.site.latitude !== undefined) patch.site.latitude = requireNumber(p.site.latitude, 'site.latitude', { min: -90, max: 90 });
      if (p.site.longitude !== undefined) patch.site.longitude = requireNumber(p.site.longitude, 'site.longitude', { min: -180, max: 180 });
    }

    const updated = saveSettings(db, patch);
    logAudit(db, {
      userId: actor?.id || null,
      action: 'settings_update',
      target: 'site_settings',
      details: { keys: Object.keys(patch) },
      ipAddress: getClientIp(req, config),
    });
    sendJson(200, { settings: updated });
  });

  // ---------------- REPORTS & EXPORTS ----------------
  router.get('/api/reports/audit', ({ query, sendJson }) => {
    const windowHours = parseSafeInt(query.hours, 168, { min: 24, max: 720 });
    sendJson(200, buildExecutiveAuditReport(db, { windowHours }));
  });

  router.get('/api/reports/telemetry.csv', ({ query, sendText }) => {
    const assetId = query.assetId ? String(query.assetId) : null;
    if (assetId && !getAssetById(db, assetId)) {
      throw new AppError(404, 'ASSET_NOT_FOUND', `Asset ${assetId} not found`);
    }
    const limit = parseSafeInt(query.limit, 1000, { min: 1, max: 5000 });
    const csv = exportTelemetryCsv(db, { assetId, limit });
    sendText(200, csv, 'text/csv; charset=utf-8', {
      'Content-Disposition': `attachment; filename="gridlens-telemetry${assetId ? `-${assetId}` : ''}.csv"`,
    });
  });

  router.get('/api/reports/faults.csv', ({ sendText }) => {
    const csv = exportFaultsCsv(db);
    sendText(200, csv, 'text/csv; charset=utf-8', {
      'Content-Disposition': 'attachment; filename="gridlens-faults.csv"',
    });
  });
}
