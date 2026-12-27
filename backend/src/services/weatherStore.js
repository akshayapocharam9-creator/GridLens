import { withTransaction } from '../db/database.js';

const ALLOWED_SOURCES = new Set([
  'live_weather_open_meteo',
  'archived_nwp_open_meteo_previous_runs',
  'archived_nwp_open_meteo_historical',
  'user_upload_nwp',
]);

function optFinite(value, { min = -Infinity, max = Infinity } = {}) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function normalizeIsoUtc(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const s = raw.trim();
  const hasZone = /Z$|[+-]\d{2}:?\d{2}$/i.test(s);
  const ms = Date.parse(hasZone ? s : `${s}Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/**
 * Append-only versioned weather forecast persistence.
 * Never overwrites previous forecast runs (UNIQUE(site_id, model, issued_at, valid_at) + INSERT OR IGNORE).
 * Never substitutes missing variables with climatology or constants — stores SQL NULL instead.
 */
export function persistForecastRun(db, {
  siteId,
  latitude,
  longitude,
  source,
  model,
  provenance,
  retrievedAt = new Date().toISOString(),
  snapshots = [],
} = {}) {
  if (!siteId || typeof siteId !== 'string') {
    throw new Error('siteId is required to persist weather forecast snapshots');
  }
  if (!ALLOWED_SOURCES.has(source)) {
    throw new Error(`Unsupported forecast source: ${source}. Climatology fallbacks must never be stored as NWP.`);
  }
  if (!model || typeof model !== 'string') {
    throw new Error('model identifier is required');
  }
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new Error('Valid latitude/longitude coordinates are required');
  }
  if (!provenance || typeof provenance !== 'string') {
    throw new Error('provenance description is required');
  }
  const retrievedIso = normalizeIsoUtc(retrievedAt);
  if (!retrievedIso) {
    throw new Error('Invalid retrievedAt timestamp');
  }
  if (!Array.isArray(snapshots)) {
    throw new Error('snapshots must be an array');
  }

  const stmt = db.prepare(`
    INSERT OR IGNORE INTO weather_forecasts (
      site_id, latitude, longitude, issued_at, valid_at, lead_hours,
      source, model, irradiance_wm2, ghi_instant_wm2, dni_wm2, diffuse_wm2,
      ambient_temp_c, cloud_cover_pct, wind_speed_ms, relative_humidity_pct,
      precipitation_mm, raw_variables_json, provenance, retrieved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let inserted = 0;
  let skippedDuplicate = 0;
  let rejected = 0;
  const rejections = [];

  withTransaction(db, () => {
    for (let i = 0; i < snapshots.length; i += 1) {
      const s = snapshots[i];
      if (!s || typeof s !== 'object') {
        rejected += 1;
        if (rejections.length < 10) rejections.push({ index: i, reason: 'not_an_object' });
        continue;
      }
      const issuedIso = normalizeIsoUtc(s.issuedAt ?? s.issued_at);
      const validIso = normalizeIsoUtc(s.validAt ?? s.valid_at);
      if (!issuedIso || !validIso) {
        rejected += 1;
        if (rejections.length < 10) rejections.push({ index: i, reason: 'invalid_timestamp' });
        continue;
      }
      const issuedMs = Date.parse(issuedIso);
      const validMs = Date.parse(validIso);
      const leadHoursRaw = s.leadHours ?? s.lead_hours ?? ((validMs - issuedMs) / 3_600_000);
      const leadHours = Number(leadHoursRaw);
      if (!Number.isFinite(leadHours) || leadHours < 0 || validMs < issuedMs) {
        rejected += 1;
        if (rejections.length < 10) rejections.push({ index: i, reason: 'invalid_lead_time_or_future_issue' });
        continue;
      }

      const ghi = optFinite(s.irradianceWm2 ?? s.ghiWm2 ?? s.ghi_wm2, { min: 0, max: 1600 });
      const ghiInst = optFinite(s.ghiInstantWm2 ?? s.ghi_instant_wm2, { min: 0, max: 1600 });
      const dni = optFinite(s.dniWm2 ?? s.dni_wm2, { min: 0, max: 1600 });
      const dhi = optFinite(s.diffuseWm2 ?? s.dhiWm2 ?? s.dhi_wm2, { min: 0, max: 1200 });
      const tempC = optFinite(s.ambientTempC ?? s.ambient_temp_c, { min: -90, max: 70 });
      const cloudPct = optFinite(s.cloudCoverPct ?? s.cloud_cover_pct, { min: 0, max: 100 });
      const windMs = optFinite(s.windSpeedMs ?? s.wind_speed_ms, { min: 0, max: 120 });
      const rhPct = optFinite(s.relativeHumidityPct ?? s.relative_humidity_pct, { min: 0, max: 100 });
      const precipMm = optFinite(s.precipitationMm ?? s.precipitation_mm, { min: 0, max: 500 });

      const rawVars = s.rawVariables && typeof s.rawVariables === 'object' ? JSON.stringify(s.rawVariables) : '{}';
      const info = stmt.run(
        siteId,
        lat,
        lon,
        issuedIso,
        validIso,
        Math.round(leadHours * 1000) / 1000,
        source,
        model,
        ghi,
        ghiInst,
        dni,
        dhi,
        tempC,
        cloudPct,
        windMs,
        rhPct,
        precipMm,
        rawVars,
        provenance,
        retrievedIso
      );
      if (Number(info.changes) > 0) {
        inserted += 1;
      } else {
        skippedDuplicate += 1;
      }
    }
  });

  return {
    siteId,
    model,
    source,
    received: snapshots.length,
    inserted,
    skippedDuplicate,
    rejected,
    rejections,
  };
}

/**
 * List distinct persisted forecast runs (metadata summary, zero raw dump).
 */
export function listForecastRuns(db, { siteId = null, model = null, limit = 50 } = {}) {
  const clauses = [];
  const params = [];
  if (siteId) {
    clauses.push('site_id = ?');
    params.push(siteId);
  }
  if (model) {
    clauses.push('model = ?');
    params.push(model);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(limit);

  return db.prepare(`
    SELECT
      site_id AS siteId,
      model,
      source,
      issued_at AS issuedAt,
      provenance,
      MIN(retrieved_at) AS retrievedAt,
      COUNT(*) AS rowCount,
      MIN(valid_at) AS minValidAt,
      MAX(valid_at) AS maxValidAt,
      MIN(lead_hours) AS minLeadHours,
      MAX(lead_hours) AS maxLeadHours,
      SUM(CASE WHEN irradiance_wm2 IS NOT NULL THEN 1 ELSE 0 END) AS ghiNonNullCount,
      SUM(CASE WHEN dni_wm2 IS NOT NULL THEN 1 ELSE 0 END) AS dniNonNullCount
    FROM weather_forecasts
    ${where}
    GROUP BY site_id, model, source, issued_at, provenance
    ORDER BY issued_at DESC, model ASC
    LIMIT ?
  `).all(...params);
}

/**
 * Query persisted versioned forecast snapshots.
 */
export function queryForecastSnapshots(db, {
  siteId,
  model = null,
  issuedAt = null,
  from = null,
  to = null,
  limit = 200,
} = {}) {
  const clauses = ['site_id = ?'];
  const params = [siteId];
  if (model) {
    clauses.push('model = ?');
    params.push(model);
  }
  if (issuedAt) {
    clauses.push('issued_at = ?');
    params.push(issuedAt);
  }
  if (from) {
    clauses.push('valid_at >= ?');
    params.push(from);
  }
  if (to) {
    clauses.push('valid_at <= ?');
    params.push(to);
  }
  params.push(limit);

  return db.prepare(`
    SELECT
      id, site_id AS siteId, latitude, longitude,
      issued_at AS issuedAt, valid_at AS validAt, lead_hours AS leadHours,
      source, model, irradiance_wm2 AS irradianceWm2, ghi_instant_wm2 AS ghiInstantWm2,
      dni_wm2 AS dniWm2, diffuse_wm2 AS diffuseWm2, ambient_temp_c AS ambientTempC,
      cloud_cover_pct AS cloudCoverPct, wind_speed_ms AS windSpeedMs,
      relative_humidity_pct AS relativeHumidityPct, precipitation_mm AS precipitationMm,
      provenance, retrieved_at AS retrievedAt
    FROM weather_forecasts
    WHERE ${clauses.join(' AND ')}
    ORDER BY valid_at ASC, issued_at DESC
    LIMIT ?
  `).all(...params);
}

/**
 * Great-circle distance in kilometers between two WGS84 coordinates (Haversine formula).
 */
export function haversineDistanceKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371.0;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

/**
 * Strictly causal lookup: returns the most recent forecast issued AT OR BEFORE `maxIssuedAt`
 * (and optionally AT OR AFTER `minIssuedAt` for freshness enforcement) for a given `(siteId, validAt)`.
 * Never leaks future-issued runs.
 */
export function getCausalForecast(db, { siteId, validAt, model = null, maxIssuedAt, minIssuedAt = null }) {
  if (!siteId || !validAt || !maxIssuedAt) {
    throw new Error('siteId, validAt, and maxIssuedAt are required for causal lookup');
  }
  const clauses = ['site_id = ?', 'valid_at = ?', 'issued_at <= ?'];
  const params = [siteId, validAt, maxIssuedAt];
  if (minIssuedAt) {
    clauses.push('issued_at >= ?');
    params.push(minIssuedAt);
  }
  if (model) {
    clauses.push('model = ?');
    params.push(model);
  }
  return db.prepare(`
    SELECT
      id, site_id AS siteId, latitude, longitude,
      issued_at AS issuedAt, valid_at AS validAt, lead_hours AS leadHours,
      source, model, irradiance_wm2 AS irradianceWm2, ghi_instant_wm2 AS ghiInstantWm2,
      dni_wm2 AS dniWm2, diffuse_wm2 AS diffuseWm2, ambient_temp_c AS ambientTempC,
      cloud_cover_pct AS cloudCoverPct, wind_speed_ms AS windSpeedMs,
      relative_humidity_pct AS relativeHumidityPct, precipitation_mm AS precipitationMm,
      provenance, retrieved_at AS retrievedAt
    FROM weather_forecasts
    WHERE ${clauses.join(' AND ')}
    ORDER BY issued_at DESC
    LIMIT 1
  `).get(...params) || null;
}
