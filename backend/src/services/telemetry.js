import {
  computeSolarPowerKw,
  computeWindPowerKw,
  deriveElectricals,
  round,
  stepBatteryState,
  synthesizeSiteLoadKw,
  synthesizeSiteWeather,
} from './physics.js';

export const DEFAULT_SETTINGS = Object.freeze({
  currency: 'INR',
  currencySymbol: '₹',
  flatTariffPerKwh: 8.2,
  touPeakRatePerKwh: 11.5,
  touShoulderRatePerKwh: 8.0,
  touOffPeakRatePerKwh: 5.2,
  demandChargePerKwMonth: 320,
  gridEmissionFactorKgPerKwh: 0.716, // CEA India CO2 Baseline Database v19 weighted average reference
  emissionFactorSource: 'CEA India Baseline v19 (0.716 kg CO₂/kWh, user-configurable)',
  alerts: {
    batteryLowSocPct: 20,
    batteryCriticalSocPct: 15,
    batteryHighTempC: 42,
    pvUnderperformancePct: 22,
    windUnderperformancePct: 25,
    gridHighLoadPct: 85,
  },
  site: {
    name: 'Hyderabad Microgrid Site',
    latitude: 17.385,
    longitude: 78.4867,
    timezone: 'Asia/Kolkata',
  },
});

export function getSettings(db) {
  const row = db.prepare('SELECT value_json FROM settings WHERE key = ?').get('app_settings');
  if (!row) return structuredClone(DEFAULT_SETTINGS);
  try {
    const parsed = JSON.parse(row.value_json);
    return {
      ...structuredClone(DEFAULT_SETTINGS),
      ...parsed,
      alerts: { ...DEFAULT_SETTINGS.alerts, ...(parsed.alerts || {}) },
      site: { ...DEFAULT_SETTINGS.site, ...(parsed.site || {}) },
    };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export function saveSettings(db, patch) {
  const current = getSettings(db);
  const next = {
    ...current,
    ...patch,
    alerts: { ...current.alerts, ...(patch.alerts || {}) },
    site: { ...current.site, ...(patch.site || {}) },
  };
  db.prepare(`
    INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run('app_settings', JSON.stringify(next), new Date().toISOString());
  return next;
}

export function listAssets(db) {
  const rows = db.prepare('SELECT * FROM assets ORDER BY type, id').all();
  return rows.map((a) => ({
    ...a,
    metadata: JSON.parse(a.metadata_json || '{}'),
  }));
}

export function getAssetById(db, id) {
  const row = db.prepare('SELECT * FROM assets WHERE id = ?').get(id);
  if (!row) return null;
  return { ...row, metadata: JSON.parse(row.metadata_json || '{}') };
}

export function getLatestTelemetryByAsset(db) {
  const rows = db.prepare(`
    SELECT t.* FROM telemetry t
    INNER JOIN (
      SELECT asset_id, MAX(ts) AS max_ts FROM telemetry GROUP BY asset_id
    ) latest ON t.asset_id = latest.asset_id AND t.ts = latest.max_ts
  `).all();
  const map = new Map();
  for (const r of rows) {
    map.set(r.asset_id, {
      ...r,
      quality_flags: JSON.parse(r.quality_flags || '[]'),
    });
  }
  return map;
}

export function queryTelemetry(db, { assetId = null, from = null, to = null, limit = 500 } = {}) {
  const clauses = [];
  const args = [];
  if (assetId) {
    clauses.push('asset_id = ?');
    args.push(assetId);
  }
  if (from) {
    clauses.push('ts >= ?');
    args.push(from);
  }
  if (to) {
    clauses.push('ts <= ?');
    args.push(to);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT * FROM (
      SELECT * FROM telemetry ${where} ORDER BY ts DESC LIMIT ?
    ) sub ORDER BY ts ASC
  `).all(...args, limit);

  return rows.map((r) => ({
    ...r,
    quality_flags: JSON.parse(r.quality_flags || '[]'),
  }));
}

/**
 * Advance the physically continuous IoT simulation by one step (5-minute equivalent or 1-hour step)
 * and persist each asset's reading with source = 'simulated_iot'.
 * Unlike the original random-number loop, power tracks weather, battery SoC evolves continuously,
 * and voltage/current obey P = V * I * pf.
 */
export function runSimulationTick(db, { timestampMs = Date.now(), dtHours = 1 / 12, evaluateFaults = null } = {}) {
  const assets = listAssets(db);
  if (assets.length === 0) return [];
  const latestMap = getLatestTelemetryByAsset(db);
  const settings = getSettings(db);
  const weather = synthesizeSiteWeather(timestampMs, { latitude: settings.site.latitude });
  const ts = new Date(timestampMs).toISOString();

  // First pass: solar, wind, and load
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO telemetry (
      asset_id, ts, voltage_v, current_a, power_kw, energy_kwh, temperature_c,
      soc_pct, irradiance_wm2, wind_speed_ms, ambient_temp_c, cloud_cover_pct,
      expected_power_kw, efficiency_pct, frequency_hz, power_factor,
      data_quality, quality_flags, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let totalGenKw = 0;
  let totalLoadKw = 0;
  const generated = [];

  for (const asset of assets) {
    if (asset.type === 'solar') {
      const soiling = Number(asset.metadata?.soilingFactor ?? 0.96);
      const expected = computeSolarPowerKw({
        ratedCapacityKw: asset.rated_capacity_kw,
        irradianceWm2: weather.irradianceWm2,
        ambientTempC: weather.ambientTempC,
        soilingFactor: 0.97,
      });
      const actual = computeSolarPowerKw({
        ratedCapacityKw: asset.rated_capacity_kw,
        irradianceWm2: weather.irradianceWm2,
        ambientTempC: weather.ambientTempC,
        soilingFactor: soiling,
      });
      const elec = deriveElectricals(actual.powerKw, asset.nominal_voltage_v, {
        powerFactor: 0.98,
        driftRatio: (Math.random() - 0.5) * 0.015,
      });
      totalGenKw += actual.powerKw;
      const rec = {
        asset_id: asset.id,
        ts,
        voltage_v: elec.voltageV,
        current_a: elec.currentA,
        power_kw: actual.powerKw,
        energy_kwh: round(actual.powerKw * dtHours, 4),
        temperature_c: actual.cellTempC,
        soc_pct: null,
        irradiance_wm2: weather.irradianceWm2,
        wind_speed_ms: weather.windSpeedMs,
        ambient_temp_c: weather.ambientTempC,
        cloud_cover_pct: weather.cloudCoverPct,
        expected_power_kw: expected.powerKw,
        efficiency_pct: actual.efficiencyPct,
        frequency_hz: elec.frequencyHz,
        power_factor: elec.powerFactor,
        data_quality: 'valid',
        quality_flags: [],
        source: 'simulated_iot',
      };
      insertStmt.run(
        rec.asset_id, rec.ts, rec.voltage_v, rec.current_a, rec.power_kw, rec.energy_kwh,
        rec.temperature_c, rec.soc_pct, rec.irradiance_wm2, rec.wind_speed_ms, rec.ambient_temp_c,
        rec.cloud_cover_pct, rec.expected_power_kw, rec.efficiency_pct, rec.frequency_hz, rec.power_factor,
        rec.data_quality, '[]', rec.source
      );
      generated.push({ asset, record: rec });
    } else if (asset.type === 'wind') {
      const yawLoss = Number(asset.metadata?.yawLossFactor ?? 1.0);
      const expected = computeWindPowerKw({
        ratedCapacityKw: asset.rated_capacity_kw,
        windSpeedMs: weather.windSpeedMs,
        ambientTempC: weather.ambientTempC,
      });
      const actual = computeWindPowerKw({
        ratedCapacityKw: asset.rated_capacity_kw,
        windSpeedMs: weather.windSpeedMs,
        ambientTempC: weather.ambientTempC,
        yawLossFactor: yawLoss,
      });
      const nacelleTemp = round(weather.ambientTempC + 10 + (actual.powerKw / asset.rated_capacity_kw) * 18, 2);
      const elec = deriveElectricals(actual.powerKw, asset.nominal_voltage_v, {
        powerFactor: 0.95,
        driftRatio: (Math.random() - 0.5) * 0.02,
      });
      totalGenKw += actual.powerKw;
      const rec = {
        asset_id: asset.id,
        ts,
        voltage_v: elec.voltageV,
        current_a: elec.currentA,
        power_kw: actual.powerKw,
        energy_kwh: round(actual.powerKw * dtHours, 4),
        temperature_c: nacelleTemp,
        soc_pct: null,
        irradiance_wm2: weather.irradianceWm2,
        wind_speed_ms: weather.windSpeedMs,
        ambient_temp_c: weather.ambientTempC,
        cloud_cover_pct: weather.cloudCoverPct,
        expected_power_kw: expected.powerKw,
        efficiency_pct: actual.efficiencyPct,
        frequency_hz: elec.frequencyHz,
        power_factor: elec.powerFactor,
        data_quality: 'valid',
        quality_flags: actual.cutOut ? ['storm_cutout'] : [],
        source: 'simulated_iot',
      };
      insertStmt.run(
        rec.asset_id, rec.ts, rec.voltage_v, rec.current_a, rec.power_kw, rec.energy_kwh,
        rec.temperature_c, rec.soc_pct, rec.irradiance_wm2, rec.wind_speed_ms, rec.ambient_temp_c,
        rec.cloud_cover_pct, rec.expected_power_kw, rec.efficiency_pct, rec.frequency_hz, rec.power_factor,
        rec.data_quality, JSON.stringify(rec.quality_flags), rec.source
      );
      generated.push({ asset, record: rec });
    } else if (asset.type === 'load') {
      const loadKw = synthesizeSiteLoadKw(timestampMs, { basePeakKw: asset.rated_capacity_kw * 0.9 });
      totalLoadKw += loadKw;
      const elec = deriveElectricals(loadKw, asset.nominal_voltage_v, {
        powerFactor: 0.92,
        driftRatio: (Math.random() - 0.5) * 0.015,
      });
      const rec = {
        asset_id: asset.id,
        ts,
        voltage_v: elec.voltageV,
        current_a: elec.currentA,
        power_kw: loadKw,
        energy_kwh: round(loadKw * dtHours, 4),
        temperature_c: round(weather.ambientTempC + 6 + (loadKw / asset.rated_capacity_kw) * 14, 2),
        soc_pct: null,
        irradiance_wm2: weather.irradianceWm2,
        wind_speed_ms: weather.windSpeedMs,
        ambient_temp_c: weather.ambientTempC,
        cloud_cover_pct: weather.cloudCoverPct,
        expected_power_kw: loadKw,
        efficiency_pct: 96.5,
        frequency_hz: elec.frequencyHz,
        power_factor: elec.powerFactor,
        data_quality: 'valid',
        quality_flags: [],
        source: 'simulated_iot',
      };
      insertStmt.run(
        rec.asset_id, rec.ts, rec.voltage_v, rec.current_a, rec.power_kw, rec.energy_kwh,
        rec.temperature_c, rec.soc_pct, rec.irradiance_wm2, rec.wind_speed_ms, rec.ambient_temp_c,
        rec.cloud_cover_pct, rec.expected_power_kw, rec.efficiency_pct, rec.frequency_hz, rec.power_factor,
        rec.data_quality, '[]', rec.source
      );
      generated.push({ asset, record: rec });
    }
  }

  // Second pass: physically continuous battery storage response to net surplus/deficit
  const netKw = totalGenKw - totalLoadKw;
  for (const asset of assets.filter((a) => a.type === 'battery')) {
    const prev = latestMap.get(asset.id);
    const prevSoc = prev?.soc_pct ?? 60;
    const prevTemp = prev?.temperature_c ?? 28;
    const step = stepBatteryState({
      socPct: prevSoc,
      energyCapacityKwh: asset.energy_capacity_kwh || asset.rated_capacity_kw * 2,
      ratedPowerKw: asset.rated_capacity_kw,
      requestedNetKw: netKw,
      dtHours,
      minSocPct: settings.alerts.batteryCriticalSocPct,
      maxSocPct: 95,
    });
    const thermalTarget = weather.ambientTempC + 2 + (Math.abs(step.actualPowerKw) / asset.rated_capacity_kw) * 9;
    const cellTempC = round(prevTemp * 0.8 + thermalTarget * 0.2, 2);
    const elec = deriveElectricals(step.actualPowerKw, asset.nominal_voltage_v, { powerFactor: 0.99 });
    const rec = {
      asset_id: asset.id,
      ts,
      voltage_v: elec.voltageV,
      current_a: elec.currentA,
      power_kw: step.actualPowerKw,
      energy_kwh: round(Math.abs(step.actualPowerKw) * dtHours, 4),
      temperature_c: cellTempC,
      soc_pct: step.nextSocPct,
      irradiance_wm2: weather.irradianceWm2,
      wind_speed_ms: weather.windSpeedMs,
      ambient_temp_c: weather.ambientTempC,
      cloud_cover_pct: weather.cloudCoverPct,
      expected_power_kw: round(netKw, 3),
      efficiency_pct: 95.0,
      frequency_hz: elec.frequencyHz,
      power_factor: 0.99,
      data_quality: 'valid',
      quality_flags: [],
      source: 'simulated_iot',
    };
    insertStmt.run(
      rec.asset_id, rec.ts, rec.voltage_v, rec.current_a, rec.power_kw, rec.energy_kwh,
      rec.temperature_c, rec.soc_pct, rec.irradiance_wm2, rec.wind_speed_ms, rec.ambient_temp_c,
      rec.cloud_cover_pct, rec.expected_power_kw, rec.efficiency_pct, rec.frequency_hz, rec.power_factor,
      rec.data_quality, '[]', rec.source
    );
    generated.push({ asset, record: rec });
  }

  if (typeof evaluateFaults === 'function') {
    for (const { asset, record } of generated) {
      evaluateFaults(db, asset, record, settings.alerts);
    }
  }

  return generated;
}
