import { round } from './physics.js';
import { getLatestTelemetryByAsset, getSettings, listAssets } from './telemetry.js';
import { summarizeFaults } from './faults.js';
import { detectTimeGaps } from './ingestion.js';

/**
 * Compute fleet-level and asset-level renewable energy KPIs from persisted telemetry.
 * Every formula is transparent and traceable (documented in docs/METHODOLOGY.md).
 */
export function computeFleetOverview(db, { windowHours = 168 } = {}) {
  const assets = listAssets(db);
  const settings = getSettings(db);
  const latestMap = getLatestTelemetryByAsset(db);
  const faultSummary = summarizeFaults(db);

  // Anchor trailing window to the latest hour with aligned generation+load fleet data
  // (prevents a single-asset future-dated CSV upload from collapsing the fleet window to 1-3 rows).
  const alignedRow = db.prepare(`
    SELECT MAX(hour_ts) AS max_ts FROM (
      SELECT substr(t.ts, 1, 13) || ':00:00.000Z' AS hour_ts,
             SUM(CASE WHEN a.type IN ('solar','wind') THEN 1 ELSE 0 END) AS gen_cnt,
             SUM(CASE WHEN a.type = 'load' THEN 1 ELSE 0 END) AS load_cnt
      FROM telemetry t
      INNER JOIN assets a ON a.id = t.asset_id
      GROUP BY hour_ts
      HAVING gen_cnt > 0 AND load_cnt > 0
    )
  `).get();
  const latestRow = db.prepare('SELECT MAX(ts) AS max_ts, MIN(ts) AS min_ts FROM telemetry').get();
  const maxTs = alignedRow?.max_ts || latestRow?.max_ts || null;
  const fromTs = maxTs
    ? new Date(Date.parse(maxTs) - (windowHours - 1) * 3_600_000).toISOString()
    : null;

  const assetSummaries = [];
  let totalRatedSolarKw = 0;
  let totalRatedWindKw = 0;
  let totalBatteryKwh = 0;
  let currentSolarKw = 0;
  let currentWindKw = 0;
  let currentLoadKw = 0;
  let currentBatteryKw = 0;
  let currentBatterySoc = null;
  let currentBatteryTemp = null;

  for (const a of assets) {
    const latest = latestMap.get(a.id) || null;
    if (a.type === 'solar') {
      totalRatedSolarKw += a.rated_capacity_kw;
      currentSolarKw += latest?.power_kw ?? 0;
    } else if (a.type === 'wind') {
      totalRatedWindKw += a.rated_capacity_kw;
      currentWindKw += latest?.power_kw ?? 0;
    } else if (a.type === 'load') {
      currentLoadKw += latest?.power_kw ?? 0;
    } else if (a.type === 'battery') {
      totalBatteryKwh += a.energy_capacity_kwh || 0;
      currentBatteryKw += latest?.power_kw ?? 0;
      currentBatterySoc = latest?.soc_pct ?? null;
      currentBatteryTemp = latest?.temperature_c ?? null;
    }

    const stats = fromTs
      ? db.prepare(`
          SELECT
            COUNT(*) AS samples,
            COALESCE(SUM(energy_kwh), 0) AS total_kwh,
            COALESCE(AVG(power_kw), 0) AS avg_kw,
            COALESCE(MAX(power_kw), 0) AS peak_kw,
            COALESCE(SUM(expected_power_kw), 0) AS total_expected_kw,
            COALESCE(AVG(efficiency_pct), 0) AS avg_eff_pct,
            SUM(CASE WHEN data_quality = 'valid' THEN 1 ELSE 0 END) AS valid_count,
            SUM(CASE WHEN data_quality = 'imputed' THEN 1 ELSE 0 END) AS imputed_count,
            SUM(CASE WHEN data_quality = 'suspect' THEN 1 ELSE 0 END) AS suspect_count
          FROM telemetry
          WHERE asset_id = ? AND ts >= ?
        `).get(a.id, fromTs)
      : { samples: 0, total_kwh: 0, avg_kw: 0, peak_kw: 0, total_expected_kw: 0, avg_eff_pct: 0, valid_count: 0, imputed_count: 0, suspect_count: 0 };

    const capacityFactorPct = a.type !== 'battery' && stats.samples > 0
      ? round((Math.abs(stats.avg_kw) / Math.max(0.1, a.rated_capacity_kw)) * 100, 1)
      : null;
    const performanceRatioPct = (a.type === 'solar' || a.type === 'wind') && stats.total_expected_kw > 0.1
      ? round((stats.total_kwh / stats.total_expected_kw) * 100, 1)
      : null;
    const openFaults = db.prepare('SELECT COUNT(*) AS cnt FROM faults WHERE asset_id = ? AND status = ?').get(a.id, 'open').cnt;

    const healthStatus = openFaults > 0 && performanceRatioPct !== null && performanceRatioPct < 80
      ? 'degraded'
      : (openFaults > 0 ? 'warning' : 'online');

    assetSummaries.push({
      id: a.id,
      name: a.name,
      type: a.type,
      siteName: a.site_name,
      ratedCapacityKw: a.rated_capacity_kw,
      energyCapacityKwh: a.energy_capacity_kwh,
      nominalVoltageV: a.nominal_voltage_v,
      status: healthStatus,
      openFaults,
      latest,
      window: {
        hours: windowHours,
        samples: stats.samples,
        totalKwh: round(stats.total_kwh, 2),
        avgKw: round(stats.avg_kw, 2),
        peakKw: round(stats.peak_kw, 2),
        capacityFactorPct,
        performanceRatioPct,
        avgEfficiencyPct: round(stats.avg_eff_pct, 1),
        dataQuality: {
          valid: stats.valid_count,
          imputed: stats.imputed_count,
          suspect: stats.suspect_count,
        },
      },
    });
  }

  // Build aligned hourly fleet series for the window
  const fleetRows = fromTs
    ? db.prepare(`
        SELECT
          substr(t.ts, 1, 13) || ':00:00.000Z' AS hour_ts,
          SUM(CASE WHEN a.type = 'solar' THEN t.power_kw ELSE 0 END) AS solar_kw,
          SUM(CASE WHEN a.type = 'wind' THEN t.power_kw ELSE 0 END) AS wind_kw,
          SUM(CASE WHEN a.type = 'load' THEN t.power_kw ELSE 0 END) AS load_kw,
          AVG(CASE WHEN a.type = 'battery' THEN t.soc_pct ELSE NULL END) AS battery_soc_pct,
          SUM(CASE WHEN a.type = 'battery' THEN t.power_kw ELSE 0 END) AS battery_kw,
          AVG(t.irradiance_wm2) AS irradiance_wm2,
          AVG(t.wind_speed_ms) AS wind_speed_ms,
          AVG(t.ambient_temp_c) AS ambient_temp_c,
          MAX(t.source) AS source
        FROM telemetry t
        INNER JOIN assets a ON a.id = t.asset_id
        WHERE t.ts >= ? AND t.ts <= ?
        GROUP BY hour_ts
        ORDER BY hour_ts ASC
      `).all(fromTs, maxTs)
    : [];

  let totalSolarKwh = 0;
  let totalWindKwh = 0;
  let totalLoadKwh = 0;
  let totalGridImportKwh = 0;
  let totalCurtailmentKwh = 0;
  let peakLoadKw = 0;
  let renewableCoveredKwh = 0;

  const series = fleetRows.map((row) => {
    const solar = round(row.solar_kw || 0, 2);
    const wind = round(row.wind_kw || 0, 2);
    const load = round(row.load_kw || 0, 2);
    const battKw = round(row.battery_kw || 0, 2); // +charge, -discharge
    const gen = round(solar + wind, 2);
    // Net grid balance: Load - Gen + BatteryCharge (positive = import from grid, negative = export/curtailed)
    const netGrid = round(load - gen + battKw, 2);
    const importKw = Math.max(0, netGrid);
    const exportKw = Math.max(0, -netGrid);

    totalSolarKwh += solar;
    totalWindKwh += wind;
    totalLoadKwh += load;
    totalGridImportKwh += importKw;
    totalCurtailmentKwh += exportKw;
    renewableCoveredKwh += Math.max(0, load - importKw);
    if (load > peakLoadKw) peakLoadKw = load;

    return {
      ts: row.hour_ts,
      solarKw: solar,
      windKw: wind,
      renewableKw: gen,
      loadKw: load,
      batteryKw: battKw,
      batterySocPct: row.battery_soc_pct !== null ? round(row.battery_soc_pct, 1) : null,
      gridImportKw: round(importKw, 2),
      gridExportKw: round(exportKw, 2),
      irradianceWm2: round(row.irradiance_wm2 || 0, 1),
      windSpeedMs: round(row.wind_speed_ms || 0, 2),
      ambientTempC: round(row.ambient_temp_c || 0, 1),
      source: row.source,
    };
  });

  const totalGenKwh = totalSolarKwh + totalWindKwh;
  const renewableSharePct = totalLoadKwh > 0 ? round((renewableCoveredKwh / totalLoadKwh) * 100, 1) : 0;
  const avgLoadKw = series.length > 0 ? totalLoadKwh / series.length : 0;
  const loadFactorPct = peakLoadKw > 0 ? round((avgLoadKw / peakLoadKw) * 100, 1) : 0;
  const co2AvoidedKg = round(Math.max(0, totalLoadKwh - totalGridImportKwh) * settings.gridEmissionFactorKgPerKwh, 1);
  const gridCostSaved = round(Math.max(0, totalLoadKwh - totalGridImportKwh) * settings.flatTariffPerKwh, 0);

  // Overall data quality summary
  const dqRow = fromTs
    ? db.prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN data_quality = 'valid' THEN 1 ELSE 0 END) AS valid,
          SUM(CASE WHEN data_quality = 'imputed' THEN 1 ELSE 0 END) AS imputed,
          SUM(CASE WHEN data_quality = 'suspect' THEN 1 ELSE 0 END) AS suspect,
          COUNT(DISTINCT source) AS source_count
        FROM telemetry WHERE ts >= ?
      `).get(fromTs)
    : { total: 0, valid: 0, imputed: 0, suspect: 0, source_count: 0 };

  const distinctSources = fromTs
    ? db.prepare('SELECT DISTINCT source FROM telemetry WHERE ts >= ?').all(fromTs).map((r) => r.source)
    : [];

  return {
    generatedAt: new Date().toISOString(),
    dataProvenance: distinctSources.length > 0 ? distinctSources : ['none'],
    site: settings.site,
    window: { hours: windowHours, fromTs, toTs: maxTs, intervals: series.length },
    capacity: {
      solarKw: round(totalRatedSolarKw, 1),
      windKw: round(totalRatedWindKw, 1),
      totalRenewableKw: round(totalRatedSolarKw + totalRatedWindKw, 1),
      batteryKwh: round(totalBatteryKwh, 1),
    },
    current: {
      solarKw: round(currentSolarKw, 2),
      windKw: round(currentWindKw, 2),
      totalRenewableKw: round(currentSolarKw + currentWindKw, 2),
      loadKw: round(currentLoadKw, 2),
      batteryKw: round(currentBatteryKw, 2),
      batterySocPct: currentBatterySoc !== null ? round(currentBatterySoc, 1) : null,
      batteryTempC: currentBatteryTemp !== null ? round(currentBatteryTemp, 1) : null,
      gridNetKw: round(currentLoadKw - (currentSolarKw + currentWindKw) + currentBatteryKw, 2),
    },
    kpis: {
      totalSolarKwh: round(totalSolarKwh, 1),
      totalWindKwh: round(totalWindKwh, 1),
      totalGenerationKwh: round(totalGenKwh, 1),
      totalLoadKwh: round(totalLoadKwh, 1),
      gridImportKwh: round(totalGridImportKwh, 1),
      gridExportOrCurtailmentKwh: round(totalCurtailmentKwh, 1),
      peakLoadKw: round(peakLoadKw, 2),
      loadFactorPct,
      renewableSharePct,
      co2AvoidedKg,
      estimatedGridCostSaved: gridCostSaved,
      currency: settings.currency,
      currencySymbol: settings.currencySymbol,
      emissionFactorKgPerKwh: settings.gridEmissionFactorKgPerKwh,
    },
    dataQuality: {
      totalRecords: dqRow.total || 0,
      valid: dqRow.valid || 0,
      imputed: dqRow.imputed || 0,
      suspect: dqRow.suspect || 0,
      completenessPct: dqRow.total > 0 ? round(((dqRow.valid + dqRow.imputed) / dqRow.total) * 100, 1) : 100,
    },
    faults: faultSummary,
    assets: assetSummaries,
    series,
  };
}

export function getAssetQualityAudit(db, assetId) {
  const rows = db.prepare('SELECT ts, data_quality, quality_flags FROM telemetry WHERE asset_id = ? ORDER BY ts ASC').all(assetId);
  const timestamps = rows.map((r) => r.ts);
  const gaps = detectTimeGaps(timestamps, 3_600_000);
  const flagCounts = {};
  let valid = 0;
  let imputed = 0;
  let suspect = 0;

  for (const r of rows) {
    if (r.data_quality === 'valid') valid += 1;
    else if (r.data_quality === 'imputed') imputed += 1;
    else suspect += 1;
    for (const f of JSON.parse(r.quality_flags || '[]')) {
      flagCounts[f] = (flagCounts[f] || 0) + 1;
    }
  }

  return {
    assetId,
    totalRecords: rows.length,
    valid,
    imputed,
    suspect,
    flagCounts,
    gaps,
  };
}
