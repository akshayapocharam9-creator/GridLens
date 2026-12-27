import { AppError } from '../http/validate.js';
import { clamp, round } from './physics.js';

/**
 * Physical & sensor validation bounds per asset type.
 * Flags out-of-range, missing, duplicate, negative-generation, spike, and stuck-sensor anomalies.
 */
export const SENSOR_BOUNDS = Object.freeze({
  solar: { powerMin: -0.05, powerMaxRatio: 1.12, tempMin: -20, tempMax: 95, voltageRatioMin: 0.7, voltageRatioMax: 1.25 },
  wind: { powerMin: -0.1, powerMaxRatio: 1.15, tempMin: -30, tempMax: 85, voltageRatioMin: 0.75, voltageRatioMax: 1.22 },
  battery: { powerMinRatio: -1.15, powerMaxRatio: 1.15, tempMin: -15, tempMax: 65, socMin: 0, socMax: 100 },
  load: { powerMin: 0, powerMaxRatio: 1.5, tempMin: -10, tempMax: 85, voltageRatioMin: 0.82, voltageRatioMax: 1.15 },
});

function toNullableNumber(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : NaN;
}

/**
 * Minimal RFC-4180 compliant CSV parser (handles quoted fields, escaped quotes, BOM, CRLF).
 */
export function parseCsv(csvText) {
  if (typeof csvText !== 'string') {
    throw new AppError(400, 'INVALID_CSV', 'CSV payload must be text');
  }
  const clean = csvText.replace(/^\uFEFF/, '').trim();
  if (!clean) {
    throw new AppError(400, 'EMPTY_CSV', 'CSV file is empty');
  }

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    const next = clean[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || (ch === '\r' && next === '\n')) {
      if (ch === '\r') i += 1;
      row.push(field.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\r') {
      row.push(field.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new AppError(400, 'MALFORMED_CSV', 'Unclosed quoted field in CSV input');
  }

  row.push(field.trim());
  if (row.some((c) => c !== '')) rows.push(row);

  if (rows.length < 2) {
    throw new AppError(400, 'EMPTY_CSV', 'CSV must include a header row and at least one data row');
  }

  const headers = rows[0].map((h) => h.toLowerCase().replace(/[^a-z0-9_]/g, '_'));
  return rows.slice(1).map((vals) => {
    const obj = {};
    headers.forEach((h, idx) => {
      if (h) obj[h] = vals[idx] ?? '';
    });
    return obj;
  });
}

const COLUMN_ALIASES = {
  ts: ['ts', 'timestamp', 'time', 'date', 'datetime', 'recorded_at'],
  power_kw: ['power_kw', 'power', 'kw', 'active_power_kw', 'output_kw'],
  energy_kwh: ['energy_kwh', 'energy', 'kwh'],
  voltage_v: ['voltage_v', 'voltage', 'v'],
  current_a: ['current_a', 'current', 'amps', 'a'],
  temperature_c: ['temperature_c', 'temp_c', 'temperature', 'cell_temp_c', 'temp'],
  soc_pct: ['soc_pct', 'soc', 'battery_pct', 'state_of_charge'],
  irradiance_wm2: ['irradiance_wm2', 'irradiance', 'ghi', 'ghi_wm2'],
  wind_speed_ms: ['wind_speed_ms', 'wind_speed', 'wind_ms', 'wind'],
  ambient_temp_c: ['ambient_temp_c', 'ambient_temp', 'amb_temp_c'],
  cloud_cover_pct: ['cloud_cover_pct', 'cloud_cover', 'clouds'],
  frequency_hz: ['frequency_hz', 'frequency', 'freq_hz'],
  power_factor: ['power_factor', 'pf'],
};

function pickAlias(record, canonical) {
  for (const key of COLUMN_ALIASES[canonical] || [canonical]) {
    if (Object.prototype.hasOwnProperty.call(record, key)) return record[key];
  }
  return undefined;
}

/**
 * Validate a single telemetry reading against physical bounds.
 * Returns normalized reading with quality classification and explicit flag list.
 */
export function validateReading(raw, asset, prevPowerKw = null, recentPowers = []) {
  const flags = [];
  const rawTs = pickAlias(raw, 'ts');
  const tsMs = Date.parse(String(rawTs || ''));
  if (!Number.isFinite(tsMs)) {
    return { rejected: true, reason: 'Invalid or missing timestamp', raw };
  }
  const ts = new Date(tsMs).toISOString();

  let powerKw = toNullableNumber(pickAlias(raw, 'power_kw'));
  if (Number.isNaN(powerKw)) {
    return { rejected: true, reason: 'Non-numeric power_kw value', raw };
  }

  let dataQuality = 'valid';
  const rated = Math.max(0.1, Number(asset.rated_capacity_kw) || 1);
  const nomV = Math.max(1, Number(asset.nominal_voltage_v) || 400);
  const bounds = SENSOR_BOUNDS[asset.type] || SENSOR_BOUNDS.solar;

  // Missing power -> impute with previous valid reading (flagged) or reject if impossible
  if (powerKw === null) {
    if (prevPowerKw !== null && Number.isFinite(prevPowerKw)) {
      powerKw = round(prevPowerKw, 3);
      dataQuality = 'imputed';
      flags.push('power_missing_imputed');
    } else {
      return { rejected: true, reason: 'Missing power_kw with no prior reading to impute', raw };
    }
  }

  if (asset.type === 'battery') {
    const minB = rated * bounds.powerMinRatio;
    const maxB = rated * bounds.powerMaxRatio;
    if (powerKw < minB || powerKw > maxB) {
      flags.push('power_out_of_range');
      dataQuality = 'suspect';
      powerKw = clamp(powerKw, minB, maxB);
    }
  } else {
    if (powerKw < bounds.powerMin) {
      flags.push('negative_power_clamped');
      dataQuality = 'suspect';
      powerKw = 0;
    } else if (powerKw > rated * bounds.powerMaxRatio) {
      flags.push('power_exceeds_rated');
      dataQuality = 'suspect';
    }
  }

  // Stuck sensor check (5+ identical non-zero readings in a row)
  if (recentPowers.length >= 4 && Math.abs(powerKw) > 0.05) {
    const allSame = recentPowers.slice(-4).every((p) => Math.abs(p - powerKw) < 1e-4);
    if (allSame) {
      flags.push('stuck_sensor_suspected');
      dataQuality = dataQuality === 'valid' ? 'suspect' : dataQuality;
    }
  }

  let energyKwh = toNullableNumber(pickAlias(raw, 'energy_kwh'));
  if (energyKwh === null || Number.isNaN(energyKwh)) {
    energyKwh = round(Math.abs(powerKw), 3); // Assume 1h interval fallback when omitted
    flags.push('energy_derived_1h');
  }

  const voltageV = toNullableNumber(pickAlias(raw, 'voltage_v'));
  const currentA = toNullableNumber(pickAlias(raw, 'current_a'));
  const tempC = toNullableNumber(pickAlias(raw, 'temperature_c'));
  const socPct = toNullableNumber(pickAlias(raw, 'soc_pct'));
  const irr = toNullableNumber(pickAlias(raw, 'irradiance_wm2'));
  const wind = toNullableNumber(pickAlias(raw, 'wind_speed_ms'));
  const ambTemp = toNullableNumber(pickAlias(raw, 'ambient_temp_c'));
  const clouds = toNullableNumber(pickAlias(raw, 'cloud_cover_pct'));
  const freq = toNullableNumber(pickAlias(raw, 'frequency_hz'));
  const pf = toNullableNumber(pickAlias(raw, 'power_factor'));

  if (voltageV !== null && !Number.isNaN(voltageV) && asset.type !== 'battery') {
    if (voltageV < nomV * bounds.voltageRatioMin || voltageV > nomV * bounds.voltageRatioMax) {
      flags.push('voltage_out_of_range');
      dataQuality = 'suspect';
    }
  }
  if (tempC !== null && !Number.isNaN(tempC) && (tempC < bounds.tempMin || tempC > bounds.tempMax)) {
    flags.push('temperature_out_of_range');
    dataQuality = 'suspect';
  }
  if (socPct !== null && !Number.isNaN(socPct) && (socPct < 0 || socPct > 100)) {
    flags.push('soc_out_of_bounds');
    dataQuality = 'suspect';
  }
  if (irr !== null && !Number.isNaN(irr) && (irr < 0 || irr > 1400)) {
    flags.push('irradiance_out_of_range');
    dataQuality = 'suspect';
  }
  if (wind !== null && !Number.isNaN(wind) && (wind < 0 || wind > 60)) {
    flags.push('wind_speed_out_of_range');
    dataQuality = 'suspect';
  }

  return {
    rejected: false,
    record: {
      asset_id: asset.id,
      ts,
      voltage_v: Number.isFinite(voltageV) ? round(voltageV, 2) : null,
      current_a: Number.isFinite(currentA) ? round(currentA, 2) : null,
      power_kw: round(powerKw, 3),
      energy_kwh: round(energyKwh, 3),
      temperature_c: Number.isFinite(tempC) ? round(tempC, 2) : null,
      soc_pct: Number.isFinite(socPct) ? round(clamp(socPct, 0, 100), 2) : null,
      irradiance_wm2: Number.isFinite(irr) ? round(Math.max(0, irr), 1) : null,
      wind_speed_ms: Number.isFinite(wind) ? round(Math.max(0, wind), 2) : null,
      ambient_temp_c: Number.isFinite(ambTemp) ? round(ambTemp, 2) : null,
      cloud_cover_pct: Number.isFinite(clouds) ? round(clamp(clouds, 0, 100), 1) : null,
      frequency_hz: Number.isFinite(freq) ? round(freq, 3) : null,
      power_factor: Number.isFinite(pf) ? round(clamp(pf, 0, 1), 3) : null,
      data_quality: dataQuality,
      quality_flags: flags,
    },
  };
}

/**
 * Ingest a batch of raw readings (from CSV upload, JSON batch, or IoT MQTT bridge)
 * with deduplication, validation, quality logging, and transaction safety.
 */
export function ingestTelemetryBatch(db, asset, rawRecords, { source = 'user_upload', filename = null } = {}) {
  if (!Array.isArray(rawRecords) || rawRecords.length === 0) {
    throw new AppError(400, 'EMPTY_DATASET', 'No telemetry records provided');
  }
  if (rawRecords.length > 10000) {
    throw new AppError(400, 'BATCH_TOO_LARGE', 'Maximum 10,000 rows per ingestion request');
  }

  // Sort chronologically where timestamps parse so imputation uses natural time order
  const ordered = [...rawRecords].sort((a, b) => {
    const ta = Date.parse(String(pickAlias(a, 'ts') || ''));
    const tb = Date.parse(String(pickAlias(b, 'ts') || ''));
    if (!Number.isFinite(ta) || !Number.isFinite(tb)) return 0;
    return ta - tb;
  });

  const existingStmt = db.prepare('SELECT 1 FROM telemetry WHERE asset_id = ? AND ts = ?');
  const insertStmt = db.prepare(`
    INSERT INTO telemetry (
      asset_id, ts, voltage_v, current_a, power_kw, energy_kwh, temperature_c,
      soc_pct, irradiance_wm2, wind_speed_ms, ambient_temp_c, cloud_cover_pct,
      expected_power_kw, efficiency_pct, frequency_hz, power_factor,
      data_quality, quality_flags, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const seenInBatch = new Set();
  const recentPowers = [];
  let prevPower = null;
  let inserted = 0;
  let duplicates = 0;
  let imputed = 0;
  let suspect = 0;
  let rejected = 0;
  const rejectionSamples = [];
  const flagCounts = {};

  db.exec('BEGIN IMMEDIATE;');
  try {
    for (const raw of ordered) {
      const checked = validateReading(raw, asset, prevPower, recentPowers);
      if (checked.rejected) {
        rejected += 1;
        if (rejectionSamples.length < 10) rejectionSamples.push(checked.reason);
        continue;
      }

      const r = checked.record;
      if (seenInBatch.has(r.ts) || existingStmt.get(asset.id, r.ts)) {
        duplicates += 1;
        continue;
      }
      seenInBatch.add(r.ts);

      if (r.data_quality === 'imputed') imputed += 1;
      if (r.data_quality === 'suspect') suspect += 1;
      for (const f of r.quality_flags) {
        flagCounts[f] = (flagCounts[f] || 0) + 1;
      }

      insertStmt.run(
        r.asset_id,
        r.ts,
        r.voltage_v,
        r.current_a,
        r.power_kw,
        r.energy_kwh,
        r.temperature_c,
        r.soc_pct,
        r.irradiance_wm2,
        r.wind_speed_ms,
        r.ambient_temp_c,
        r.cloud_cover_pct,
        null,
        null,
        r.frequency_hz,
        r.power_factor,
        r.data_quality,
        JSON.stringify(r.quality_flags),
        source
      );

      prevPower = r.power_kw;
      recentPowers.push(r.power_kw);
      if (recentPowers.length > 6) recentPowers.shift();
      inserted += 1;
    }

    const report = {
      assetId: asset.id,
      filename,
      source,
      rowsReceived: rawRecords.length,
      rowsInserted: inserted,
      rowsDuplicate: duplicates,
      rowsImputed: imputed,
      rowsSuspect: suspect,
      rowsRejected: rejected,
      flagCounts,
      rejectionSamples,
    };

    db.prepare(`
      INSERT INTO ingestion_runs (
        asset_id, filename, source, rows_received, rows_inserted,
        rows_duplicate, rows_imputed, rows_suspect, rows_rejected,
        report_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      asset.id,
      filename,
      source,
      rawRecords.length,
      inserted,
      duplicates,
      imputed,
      suspect,
      rejected,
      JSON.stringify(report),
      new Date().toISOString()
    );

    db.exec('COMMIT;');
    return report;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Ignore rollback errors
    }
    throw err;
  }
}

/**
 * Inspect gaps in hourly telemetry timestamps for a given asset.
 */
export function detectTimeGaps(timestamps, expectedIntervalMs = 3_600_000) {
  if (!Array.isArray(timestamps) || timestamps.length < 2) {
    return { gapCount: 0, totalMissingIntervals: 0, gaps: [] };
  }
  const sorted = timestamps.map((t) => Date.parse(t)).filter(Number.isFinite).sort((a, b) => a - b);
  const gaps = [];
  let totalMissing = 0;

  for (let i = 1; i < sorted.length; i += 1) {
    const delta = sorted[i] - sorted[i - 1];
    if (delta > expectedIntervalMs * 1.5) {
      const missing = Math.round(delta / expectedIntervalMs) - 1;
      totalMissing += missing;
      if (gaps.length < 25) {
        gaps.push({
          from: new Date(sorted[i - 1]).toISOString(),
          to: new Date(sorted[i]).toISOString(),
          missingIntervals: missing,
        });
      }
    }
  }

  return { gapCount: gaps.length, totalMissingIntervals: totalMissing, gaps };
}
