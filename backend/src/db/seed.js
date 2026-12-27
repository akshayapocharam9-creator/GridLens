import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { openDatabase, withTransaction } from './database.js';
import {
  clamp,
  computeSolarPowerKw,
  computeWindPowerKw,
  createRng,
  deriveElectricals,
  round,
  stepBatteryState,
  synthesizeSiteLoadKw,
  synthesizeSiteWeather,
} from '../services/physics.js';
import { evaluateReadingFaults } from '../services/faults.js';
import { DEFAULT_SETTINGS } from '../services/telemetry.js';

export const SEED_ASSETS = [
  {
    id: 'PV-NORTH-01',
    name: 'North Roof Solar Array',
    type: 'solar',
    site_name: 'Block A — North Roof',
    latitude: 17.385,
    longitude: 78.4867,
    rated_capacity_kw: 45,
    energy_capacity_kwh: null,
    nominal_voltage_v: 415,
    status: 'online',
    commission_date: '2025-02-14',
    metadata: { tiltDeg: 18, azimuthDeg: 180, panelType: 'Monocrystalline PERC', inverterModel: 'SMA Sunny Tripower 50', soilingFactor: 0.96 },
  },
  {
    id: 'PV-SOUTH-02',
    name: 'South Carport Solar Array',
    type: 'solar',
    site_name: 'Block B — Carport Canopy',
    latitude: 17.3842,
    longitude: 78.4879,
    rated_capacity_kw: 35,
    energy_capacity_kwh: null,
    nominal_voltage_v: 415,
    status: 'warning',
    commission_date: '2024-11-02',
    metadata: { tiltDeg: 15, azimuthDeg: 185, panelType: 'Bifacial Mono', inverterModel: 'Fronius Eco 35', soilingFactor: 0.89 },
  },
  {
    id: 'WT-RIDGE-01',
    name: 'West Ridge Wind Turbine',
    type: 'wind',
    site_name: 'West Ridge Mast',
    latitude: 17.3895,
    longitude: 78.4801,
    rated_capacity_kw: 50,
    energy_capacity_kwh: null,
    nominal_voltage_v: 415,
    status: 'online',
    commission_date: '2025-01-20',
    metadata: { hubHeightM: 36, rotorDiameterM: 18, cutInMs: 3.0, ratedMs: 12.0, cutOutMs: 25.0, yawLossFactor: 0.98 },
  },
  {
    id: 'BESS-MAIN-01',
    name: 'Main LiFePO₄ Battery Bank',
    type: 'battery',
    site_name: 'Energy Control Room',
    latitude: 17.3848,
    longitude: 78.4864,
    rated_capacity_kw: 40,
    energy_capacity_kwh: 120,
    nominal_voltage_v: 480,
    status: 'online',
    commission_date: '2025-03-01',
    metadata: { chemistry: 'LiFePO4', maxCycles: 4500, cyclesUsed: 182, capexPerKwh: 26000 },
  },
  {
    id: 'LOAD-SITE-01',
    name: 'Campus Microgrid Feeder',
    type: 'load',
    site_name: 'Main Substation Bus',
    latitude: 17.3849,
    longitude: 78.4865,
    rated_capacity_kw: 95,
    energy_capacity_kwh: null,
    nominal_voltage_v: 415,
    status: 'online',
    commission_date: '2024-06-15',
    metadata: { feederType: '3-Phase AC', criticalLoadPct: 38, meterClass: 'Class 0.5S' },
  },
];

/**
 * Seeds 30 days (720 hours) of continuous, physically coherent multi-asset telemetry
 * with reproducible realistic operational faults so every GridLens workflow works out of the box.
 */
export function seedDatabase(db, { reset = false, hours = 720, seed = 20260416, endTimeMs = null } = {}) {
  const count = db.prepare('SELECT COUNT(*) AS cnt FROM assets').get().cnt;
  if (count > 0 && !reset) {
    return { seeded: false, reason: 'Database already populated' };
  }

  const rng = createRng(seed);
  // Align end hour cleanly to top of current hour (or provided endTimeMs)
  const endHourMs = endTimeMs !== null
    ? Math.floor(endTimeMs / 3_600_000) * 3_600_000
    : Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;
  const startHourMs = endHourMs - (hours - 1) * 3_600_000;

  let totalRows = 0;
  let totalFaults = 0;

  withTransaction(db, () => {
    if (reset) {
      db.exec('DELETE FROM faults; DELETE FROM telemetry; DELETE FROM ingestion_runs; DELETE FROM assistant_messages; DELETE FROM assets; DELETE FROM settings;');
    }

    const insertAsset = db.prepare(`
      INSERT INTO assets (
        id, name, type, site_name, latitude, longitude, rated_capacity_kw,
        energy_capacity_kwh, nominal_voltage_v, status, commission_date, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const nowIso = new Date().toISOString();
    for (const a of SEED_ASSETS) {
      insertAsset.run(
        a.id, a.name, a.type, a.site_name, a.latitude, a.longitude,
        a.rated_capacity_kw, a.energy_capacity_kwh, a.nominal_voltage_v,
        a.status, a.commission_date, JSON.stringify(a.metadata), nowIso
      );
    }

    db.prepare('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
      'app_settings',
      JSON.stringify(DEFAULT_SETTINGS),
      nowIso
    );

    const insertTel = db.prepare(`
      INSERT INTO telemetry (
        asset_id, ts, voltage_v, current_a, power_kw, energy_kwh, temperature_c,
        soc_pct, irradiance_wm2, wind_speed_ms, ambient_temp_c, cloud_cover_pct,
        expected_power_kw, efficiency_pct, frequency_hz, power_factor,
        data_quality, quality_flags, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let batterySoc = 62;
    let batteryTemp = 27.5;
    let stuckPvValue = null;

    for (let h = 0; h < hours; h += 1) {
      const tsMs = startHourMs + h * 3_600_000;
      const ts = new Date(tsMs).toISOString();
      const weather = synthesizeSiteWeather(tsMs, { latitude: 17.385, rng });
      const ageFromEnd = hours - 1 - h;

      // Injected realistic fault scenarios (documented in docs/DATASET_NOTES.md):
      // 1. PV-SOUTH-02 progressive soiling + inverter thermal derate in the last 96h
      const pvSouthSoiling = ageFromEnd < 96 ? 0.69 : ageFromEnd < 240 ? 0.88 : 0.96;
      // 2. WT-RIDGE-01 yaw misalignment window ~140-128h ago
      const windYawLoss = ageFromEnd >= 120 && ageFromEnd <= 136 ? 0.62 : 0.98;
      // 3. BESS-MAIN-01 HVAC cooling glitch causing elevated cell temp ~32-26h ago
      const batteryCoolFault = ageFromEnd >= 24 && ageFromEnd <= 30;
      // 4. PV-NORTH-01 brief stuck pyranometer/power telemetry ~60-55h ago
      const stuckWindow = ageFromEnd >= 54 && ageFromEnd <= 58;
      // 5. Missing/imputed sample for wind sensor ~210h ago
      const imputedWind = ageFromEnd === 210;

      let totalGenKw = 0;
      const recordsThisHour = [];

      // PV-NORTH-01
      const pv1Asset = SEED_ASSETS[0];
      const pv1Exp = computeSolarPowerKw({
        ratedCapacityKw: pv1Asset.rated_capacity_kw,
        irradianceWm2: weather.irradianceWm2,
        ambientTempC: weather.ambientTempC,
        soilingFactor: 0.97,
      });
      const pv1Raw = computeSolarPowerKw({
        ratedCapacityKw: pv1Asset.rated_capacity_kw,
        irradianceWm2: weather.irradianceWm2,
        ambientTempC: weather.ambientTempC,
        soilingFactor: clamp(0.955 + (rng() - 0.5) * 0.03, 0.92, 0.99),
      });
      let pv1Power = pv1Raw.powerKw;
      let pv1Flags = [];
      let pv1Quality = 'valid';
      if (stuckWindow && pv1Raw.powerKw > 8) {
        if (stuckPvValue === null) stuckPvValue = pv1Raw.powerKw;
        pv1Power = stuckPvValue;
        pv1Flags = ['stuck_sensor_suspected'];
        pv1Quality = 'suspect';
      } else if (!stuckWindow) {
        stuckPvValue = null;
      }
      const pv1Elec = deriveElectricals(pv1Power, pv1Asset.nominal_voltage_v, { powerFactor: 0.98, driftRatio: (rng() - 0.5) * 0.015 });
      totalGenKw += pv1Power;
      recordsThisHour.push([pv1Asset, {
        voltage_v: pv1Elec.voltageV, current_a: pv1Elec.currentA, power_kw: pv1Power, energy_kwh: pv1Power,
        temperature_c: pv1Raw.cellTempC, soc_pct: null, expected_power_kw: pv1Exp.powerKw,
        efficiency_pct: pv1Raw.efficiencyPct, frequency_hz: pv1Elec.frequencyHz, power_factor: pv1Elec.powerFactor,
        data_quality: pv1Quality, quality_flags: pv1Flags,
      }]);

      // PV-SOUTH-02
      const pv2Asset = SEED_ASSETS[1];
      const pv2Exp = computeSolarPowerKw({
        ratedCapacityKw: pv2Asset.rated_capacity_kw,
        irradianceWm2: weather.irradianceWm2,
        ambientTempC: weather.ambientTempC,
        soilingFactor: 0.97,
      });
      const pv2Raw = computeSolarPowerKw({
        ratedCapacityKw: pv2Asset.rated_capacity_kw,
        irradianceWm2: weather.irradianceWm2,
        ambientTempC: weather.ambientTempC,
        soilingFactor: pvSouthSoiling + (rng() - 0.5) * 0.02,
      });
      const pv2Elec = deriveElectricals(pv2Raw.powerKw, pv2Asset.nominal_voltage_v, { powerFactor: 0.97, driftRatio: (rng() - 0.5) * 0.02 });
      totalGenKw += pv2Raw.powerKw;
      recordsThisHour.push([pv2Asset, {
        voltage_v: pv2Elec.voltageV, current_a: pv2Elec.currentA, power_kw: pv2Raw.powerKw, energy_kwh: pv2Raw.powerKw,
        temperature_c: pv2Raw.cellTempC, soc_pct: null, expected_power_kw: pv2Exp.powerKw,
        efficiency_pct: pv2Raw.efficiencyPct, frequency_hz: pv2Elec.frequencyHz, power_factor: pv2Elec.powerFactor,
        data_quality: 'valid', quality_flags: [],
      }]);

      // WT-RIDGE-01
      const wtAsset = SEED_ASSETS[2];
      const wtExp = computeWindPowerKw({
        ratedCapacityKw: wtAsset.rated_capacity_kw,
        windSpeedMs: weather.windSpeedMs,
        ambientTempC: weather.ambientTempC,
      });
      const wtRaw = computeWindPowerKw({
        ratedCapacityKw: wtAsset.rated_capacity_kw,
        windSpeedMs: weather.windSpeedMs,
        ambientTempC: weather.ambientTempC,
        yawLossFactor: windYawLoss + (rng() - 0.5) * 0.04,
      });
      const wtTemp = round(weather.ambientTempC + 10 + (wtRaw.powerKw / wtAsset.rated_capacity_kw) * 18, 2);
      const wtElec = deriveElectricals(wtRaw.powerKw, wtAsset.nominal_voltage_v, { powerFactor: 0.95, driftRatio: (rng() - 0.5) * 0.025 });
      totalGenKw += wtRaw.powerKw;
      const wtFlags = [];
      if (wtRaw.cutOut) wtFlags.push('storm_cutout');
      if (imputedWind) wtFlags.push('power_missing_imputed');
      recordsThisHour.push([wtAsset, {
        voltage_v: wtElec.voltageV, current_a: wtElec.currentA, power_kw: wtRaw.powerKw, energy_kwh: wtRaw.powerKw,
        temperature_c: wtTemp, soc_pct: null, expected_power_kw: wtExp.powerKw,
        efficiency_pct: wtRaw.efficiencyPct, frequency_hz: wtElec.frequencyHz, power_factor: wtElec.powerFactor,
        data_quality: imputedWind ? 'imputed' : 'valid', quality_flags: wtFlags,
      }]);

      // LOAD-SITE-01
      const loadAsset = SEED_ASSETS[4];
      const loadKw = synthesizeSiteLoadKw(tsMs, { basePeakKw: 70, rng });
      const loadElec = deriveElectricals(loadKw, loadAsset.nominal_voltage_v, { powerFactor: 0.92, driftRatio: (rng() - 0.5) * 0.015 });
      recordsThisHour.push([loadAsset, {
        voltage_v: loadElec.voltageV, current_a: loadElec.currentA, power_kw: loadKw, energy_kwh: loadKw,
        temperature_c: round(weather.ambientTempC + 6 + (loadKw / loadAsset.rated_capacity_kw) * 14, 2),
        soc_pct: null, expected_power_kw: loadKw, efficiency_pct: 96.5,
        frequency_hz: loadElec.frequencyHz, power_factor: loadElec.powerFactor,
        data_quality: 'valid', quality_flags: [],
      }]);

      // BESS-MAIN-01
      const bessAsset = SEED_ASSETS[3];
      const localHour = (new Date(tsMs).getUTCHours() + 5.5) % 24;
      const isOffPeak = localHour >= 23 || localHour < 5;
      let netKw = totalGenKw - loadKw;
      // Realistic BMS reserve management: gentle off-peak grid top-up when depleted
      if (isOffPeak && netKw < 0 && batterySoc < 36) {
        netKw = Math.min(18, ((42 - batterySoc) / 100) * bessAsset.energy_capacity_kwh);
      }
      const step = stepBatteryState({
        socPct: batterySoc,
        energyCapacityKwh: bessAsset.energy_capacity_kwh,
        ratedPowerKw: bessAsset.rated_capacity_kw,
        requestedNetKw: netKw,
        dtHours: 1,
        minSocPct: 14, // Allow occasional dip below 15% warning threshold for realistic alert visibility
        maxSocPct: 95,
      });
      batterySoc = step.nextSocPct;
      const targetTemp = batteryCoolFault
        ? 45.2 + rng() * 3.1
        : weather.ambientTempC + 2.5 + (Math.abs(step.actualPowerKw) / bessAsset.rated_capacity_kw) * 9;
      batteryTemp = round(batteryTemp * 0.55 + targetTemp * 0.45, 2);
      const bessElec = deriveElectricals(step.actualPowerKw, bessAsset.nominal_voltage_v, { powerFactor: 0.99 });
      recordsThisHour.push([bessAsset, {
        voltage_v: bessElec.voltageV, current_a: bessElec.currentA, power_kw: step.actualPowerKw,
        energy_kwh: round(Math.abs(step.actualPowerKw), 3), temperature_c: batteryTemp, soc_pct: batterySoc,
        expected_power_kw: round(netKw, 3), efficiency_pct: 95.0,
        frequency_hz: bessElec.frequencyHz, power_factor: 0.99,
        data_quality: 'valid', quality_flags: [],
      }]);

      // Persist all rows & evaluate diagnostic faults on the most recent 168 hours (7 days)
      for (const [asset, rec] of recordsThisHour) {
        insertTel.run(
          asset.id, ts, rec.voltage_v, rec.current_a, rec.power_kw, rec.energy_kwh,
          rec.temperature_c, rec.soc_pct, weather.irradianceWm2, weather.windSpeedMs,
          weather.ambientTempC, weather.cloudCoverPct, rec.expected_power_kw,
          rec.efficiency_pct, rec.frequency_hz, rec.power_factor,
          rec.data_quality, JSON.stringify(rec.quality_flags), 'simulated_iot'
        );
        totalRows += 1;

        if (ageFromEnd < 168) {
          const created = evaluateReadingFaults(
            db,
            asset,
            {
              ...rec,
              ts,
              irradiance_wm2: weather.irradianceWm2,
              wind_speed_ms: weather.windSpeedMs,
              ambient_temp_c: weather.ambientTempC,
            },
            DEFAULT_SETTINGS.alerts
          );
          totalFaults += created;
        }
      }
    }
  });

  return { seeded: true, assets: SEED_ASSETS.length, telemetryRows: totalRows, faultsDetected: totalFaults };
}

// Allow direct CLI execution: `npm run seed`
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cfg = loadConfig();
  const db = openDatabase(cfg.dbPath);
  const reset = process.argv.includes('--reset');
  const result = seedDatabase(db, { reset });
  console.log(JSON.stringify(result, null, 2));
  db.close();
}
