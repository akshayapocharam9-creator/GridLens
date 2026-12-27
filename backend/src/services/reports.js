import { computeFleetOverview } from './analytics.js';
import { listFaults } from './faults.js';
import { runStorageSimulation } from './storageOptimizer.js';

function escapeCsvCell(val) {
  if (val === null || val === undefined) return '';
  const str = String(val);
  // Protect against spreadsheet formula injection on exported CSV cells
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function rowsToCsv(headers, rows) {
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const r of rows) {
    lines.push(headers.map((h) => escapeCsvCell(r[h])).join(','));
  }
  return lines.join('\r\n');
}

export function exportTelemetryCsv(db, { assetId = null, limit = 1000 } = {}) {
  const sql = assetId
    ? 'SELECT asset_id, ts, voltage_v, current_a, power_kw, energy_kwh, temperature_c, soc_pct, irradiance_wm2, wind_speed_ms, ambient_temp_c, expected_power_kw, efficiency_pct, data_quality, quality_flags, source FROM telemetry WHERE asset_id = ? ORDER BY ts DESC LIMIT ?'
    : 'SELECT asset_id, ts, voltage_v, current_a, power_kw, energy_kwh, temperature_c, soc_pct, irradiance_wm2, wind_speed_ms, ambient_temp_c, expected_power_kw, efficiency_pct, data_quality, quality_flags, source FROM telemetry ORDER BY ts DESC LIMIT ?';
  const rows = assetId ? db.prepare(sql).all(assetId, limit) : db.prepare(sql).all(limit);
  const headers = [
    'asset_id', 'ts', 'voltage_v', 'current_a', 'power_kw', 'energy_kwh',
    'temperature_c', 'soc_pct', 'irradiance_wm2', 'wind_speed_ms', 'ambient_temp_c',
    'expected_power_kw', 'efficiency_pct', 'data_quality', 'quality_flags', 'source',
  ];
  return rowsToCsv(headers, rows.reverse());
}

export function exportFaultsCsv(db) {
  const rows = listFaults(db, { limit: 500 });
  const headers = [
    'id', 'asset_id', 'ts', 'fault_type', 'severity', 'status',
    'title', 'observed_value', 'expected_value', 'deviation_pct',
    'recommended_action', 'acknowledged_at', 'resolved_at', 'operator_note',
  ];
  return rowsToCsv(headers, rows);
}

export function buildExecutiveAuditReport(db, { windowHours = 168 } = {}) {
  const overview = computeFleetOverview(db, { windowHours });
  const faults = listFaults(db, { status: 'open', limit: 25 });
  const storage = runStorageSimulation(db, { windowHours, tariffMode: 'tou' });
  const ingestionRuns = db.prepare('SELECT id, asset_id, filename, source, rows_received, rows_inserted, rows_duplicate, rows_imputed, rows_suspect, rows_rejected, created_at FROM ingestion_runs ORDER BY id DESC LIMIT 10').all();

  return {
    reportTitle: 'GridLens Renewable Microgrid Operational Audit Report',
    projectConcept: 'Integration of AI and IoT for Smart Renewable Energy Management',
    generatedAt: new Date().toISOString(),
    dataProvenanceNotice:
      'Provenance tags distinguish simulated_iot (physics-based synthetic telemetry), live_weather_open_meteo, user_upload, and live_iot streams.',
    overview,
    openFaults: faults,
    storageOptimizationSummary: storage?.impact || null,
    recentIngestionRuns: ingestionRuns,
  };
}
