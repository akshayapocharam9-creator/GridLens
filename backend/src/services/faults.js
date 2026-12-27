import { round } from './physics.js';

/**
 * Automated fault & anomaly detection for renewable generation, storage, and grid feeders.
 * Compares weather-adjusted expected output vs actual telemetry, checks BMS thermal/SoC limits,
 * detects sensor quality failures, and prevents duplicate alert spam per (asset, ts, fault_type).
 */
export function evaluateReadingFaults(db, asset, reading, thresholds = {}) {
  const cfg = {
    batteryLowSocPct: thresholds.batteryLowSocPct ?? 20,
    batteryCriticalSocPct: thresholds.batteryCriticalSocPct ?? 15,
    batteryHighTempC: thresholds.batteryHighTempC ?? 42,
    pvUnderperformancePct: thresholds.pvUnderperformancePct ?? 22,
    windUnderperformancePct: thresholds.windUnderperformancePct ?? 25,
    gridHighLoadPct: thresholds.gridHighLoadPct ?? 85,
  };

  const candidates = [];
  const flags = Array.isArray(reading.quality_flags) ? reading.quality_flags : [];

  // 1. Sensor / IoT data quality faults
  if (flags.includes('stuck_sensor_suspected')) {
    candidates.push({
      fault_type: 'sensor_stuck',
      severity: 'warning',
      title: `Stuck telemetry reading on ${asset.id}`,
      description: 'Identical non-zero power output repeated across 5+ consecutive intervals; possible frozen meter or pyranometer.',
      metric_name: 'power_kw',
      observed_value: reading.power_kw,
      expected_value: reading.expected_power_kw ?? null,
      deviation_pct: null,
      recommended_action: 'Inspect RTU/Modbus polling status, verify sensor heartbeat, and cross-check adjacent meter.',
    });
  }

  if (flags.includes('voltage_out_of_range') || flags.includes('temperature_out_of_range')) {
    candidates.push({
      fault_type: 'sensor_out_of_range',
      severity: 'warning',
      title: `Out-of-range sensor reading on ${asset.id}`,
      description: `Sensor quality check flagged: ${flags.join(', ')}.`,
      metric_name: flags.includes('voltage_out_of_range') ? 'voltage_v' : 'temperature_c',
      observed_value: flags.includes('voltage_out_of_range') ? reading.voltage_v : reading.temperature_c,
      expected_value: flags.includes('voltage_out_of_range') ? asset.nominal_voltage_v : 30,
      deviation_pct: null,
      recommended_action: 'Validate transducer calibration and inspect wiring termination before relying on reading.',
    });
  }

  // 2. Solar PV weather-adjusted underperformance (soiling, shading, inverter derate)
  if (
    asset.type === 'solar' &&
    reading.expected_power_kw > Math.max(3, asset.rated_capacity_kw * 0.12) &&
    (reading.irradiance_wm2 ?? 0) >= 250
  ) {
    const devPct = ((reading.power_kw - reading.expected_power_kw) / reading.expected_power_kw) * 100;
    if (devPct <= -cfg.pvUnderperformancePct) {
      candidates.push({
        fault_type: 'pv_underperformance',
        severity: devPct <= -35 ? 'critical' : 'warning',
        title: `Solar underperformance on ${asset.id}`,
        description: `Output ${round(reading.power_kw, 1)} kW is ${round(Math.abs(devPct), 1)}% below irradiance-adjusted expectation (${round(reading.expected_power_kw, 1)} kW at ${round(reading.irradiance_wm2, 0)} W/m²).`,
        metric_name: 'power_kw',
        observed_value: round(reading.power_kw, 2),
        expected_value: round(reading.expected_power_kw, 2),
        deviation_pct: round(devPct, 1),
        recommended_action: 'Check inverter DC/AC string faults, thermal derating, shading obstructions, and schedule panel cleaning.',
      });
    }
  }

  // 3. Wind turbine storm cut-out & yaw/aerodynamic underperformance
  if (asset.type === 'wind') {
    if (flags.includes('storm_cutout')) {
      candidates.push({
        fault_type: 'wind_storm_cutout',
        severity: 'warning',
        title: `High-wind safety cut-out on ${asset.id}`,
        description: `Wind speed (${round(reading.wind_speed_ms, 1)} m/s) exceeded cut-out limit; turbine feathered for protection.`,
        metric_name: 'wind_speed_ms',
        observed_value: round(reading.wind_speed_ms, 2),
        expected_value: 25,
        deviation_pct: null,
        recommended_action: 'Monitor gusts; confirm automatic brake release and pitch reset once wind drops below re-cut-in speed.',
      });
    } else if (
      reading.expected_power_kw > Math.max(4, asset.rated_capacity_kw * 0.1) &&
      (reading.wind_speed_ms ?? 0) >= 5.0
    ) {
      const devPct = ((reading.power_kw - reading.expected_power_kw) / reading.expected_power_kw) * 100;
      if (devPct <= -cfg.windUnderperformancePct) {
        candidates.push({
          fault_type: 'wind_underperformance',
          severity: devPct <= -40 ? 'critical' : 'warning',
          title: `Wind turbine underperformance on ${asset.id}`,
          description: `Output ${round(reading.power_kw, 1)} kW is ${round(Math.abs(devPct), 1)}% below power-curve expectation (${round(reading.expected_power_kw, 1)} kW at ${round(reading.wind_speed_ms, 1)} m/s).`,
          metric_name: 'power_kw',
          observed_value: round(reading.power_kw, 2),
          expected_value: round(reading.expected_power_kw, 2),
          deviation_pct: round(devPct, 1),
          recommended_action: 'Audit yaw alignment, anemometer calibration, blade pitch controller, and curtailment signals.',
        });
      }
    }
  }

  // 4. Battery BMS protection (SoC & cell temperature)
  if (asset.type === 'battery') {
    if (reading.soc_pct !== null && reading.soc_pct !== undefined) {
      if (reading.soc_pct <= cfg.batteryCriticalSocPct) {
        candidates.push({
          fault_type: 'battery_soc_critical',
          severity: 'critical',
          title: `Critical battery SoC on ${asset.id}`,
          description: `State of charge reached ${round(reading.soc_pct, 1)}%, at or below critical reserve floor (${cfg.batteryCriticalSocPct}%).`,
          metric_name: 'soc_pct',
          observed_value: round(reading.soc_pct, 1),
          expected_value: cfg.batteryCriticalSocPct,
          deviation_pct: round(reading.soc_pct - cfg.batteryCriticalSocPct, 1),
          recommended_action: 'Suspend non-critical discharge, enable grid top-up charging, and preserve reserve for essential loads.',
        });
      } else if (reading.soc_pct <= cfg.batteryLowSocPct) {
        candidates.push({
          fault_type: 'battery_soc_low',
          severity: 'warning',
          title: `Low battery reserve on ${asset.id}`,
          description: `State of charge dropped to ${round(reading.soc_pct, 1)}% (warning threshold ${cfg.batteryLowSocPct}%).`,
          metric_name: 'soc_pct',
          observed_value: round(reading.soc_pct, 1),
          expected_value: cfg.batteryLowSocPct,
          deviation_pct: round(reading.soc_pct - cfg.batteryLowSocPct, 1),
          recommended_action: 'Review evening discharge dispatch schedule or prepare off-peak charging window.',
        });
      }
    }

    if (reading.temperature_c !== null && reading.temperature_c !== undefined && reading.temperature_c >= cfg.batteryHighTempC) {
      candidates.push({
        fault_type: 'battery_overtemp',
        severity: reading.temperature_c >= cfg.batteryHighTempC + 5 ? 'critical' : 'warning',
        title: `Elevated battery cell temperature on ${asset.id}`,
        description: `Pack temperature reached ${round(reading.temperature_c, 1)} °C (limit ${cfg.batteryHighTempC} °C).`,
        metric_name: 'temperature_c',
        observed_value: round(reading.temperature_c, 1),
        expected_value: cfg.batteryHighTempC,
        deviation_pct: round(((reading.temperature_c - cfg.batteryHighTempC) / cfg.batteryHighTempC) * 100, 1),
        recommended_action: 'Verify enclosure HVAC cooling fan, reduce C-rate charge/discharge limit, and inspect BMS thermistor logs.',
      });
    }
  }

  // 5. Grid feeder overload
  if (asset.type === 'load') {
    const loadPct = (reading.power_kw / Math.max(1, asset.rated_capacity_kw)) * 100;
    if (loadPct >= cfg.gridHighLoadPct) {
      candidates.push({
        fault_type: 'grid_overload',
        severity: loadPct >= 95 ? 'critical' : 'warning',
        title: `High feeder load on ${asset.id}`,
        description: `Feeder demand reached ${round(reading.power_kw, 1)} kW (${round(loadPct, 1)}% of ${asset.rated_capacity_kw} kW rating).`,
        metric_name: 'power_kw',
        observed_value: round(reading.power_kw, 2),
        expected_value: round(asset.rated_capacity_kw * (cfg.gridHighLoadPct / 100), 2),
        deviation_pct: round(loadPct - cfg.gridHighLoadPct, 1),
        recommended_action: 'Dispatch battery peak-shaving or defer flexible HVAC/EV loads during peak interval.',
      });
    }
  }

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO faults (
      asset_id, ts, fault_type, severity, status, title, description,
      metric_name, observed_value, expected_value, deviation_pct,
      recommended_action, source
    ) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, 'diagnostic_engine')
  `);
  const recentOpenStmt = db.prepare(`
    SELECT 1 FROM faults
    WHERE asset_id = ? AND fault_type = ? AND status = 'open'
      AND ts >= ? AND ts <= ?
      AND (severity = 'critical' OR severity = ?)
    LIMIT 1
  `);
  const cooldownMs = 6 * 3_600_000;
  const readingMs = Date.parse(reading.ts);
  const windowStart = Number.isFinite(readingMs) ? new Date(readingMs - cooldownMs).toISOString() : reading.ts;

  let inserted = 0;
  for (const c of candidates) {
    // Anti-alert-fatigue cooldown: suppress repeat open fault of equal or lower severity within 6h,
    // while ALWAYS allowing warning -> critical severity escalation.
    if (recentOpenStmt.get(asset.id, c.fault_type, windowStart, reading.ts, c.severity)) {
      continue;
    }
    const info = insertStmt.run(
      asset.id,
      reading.ts,
      c.fault_type,
      c.severity,
      c.title,
      c.description,
      c.metric_name,
      c.observed_value,
      c.expected_value,
      c.deviation_pct,
      c.recommended_action
    );
    inserted += info.changes;
  }
  return inserted;
}

export function listFaults(db, { status = null, severity = null, assetId = null, limit = 100 } = {}) {
  const clauses = [];
  const args = [];
  if (status && status !== 'all') {
    clauses.push('f.status = ?');
    args.push(status);
  }
  if (severity && severity !== 'all') {
    clauses.push('f.severity = ?');
    args.push(severity);
  }
  if (assetId && assetId !== 'all') {
    clauses.push('f.asset_id = ?');
    args.push(assetId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`
    SELECT f.*, a.name AS asset_name, a.type AS asset_type
    FROM faults f
    LEFT JOIN assets a ON a.id = f.asset_id
    ${where}
    ORDER BY
      CASE f.status WHEN 'open' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END,
      CASE f.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
      f.ts DESC
    LIMIT ?
  `).all(...args, limit);
}

export function updateFaultStatus(db, faultId, { status, note = null }) {
  const existing = db.prepare('SELECT * FROM faults WHERE id = ?').get(faultId);
  if (!existing) return null;
  const now = new Date().toISOString();
  const ackAt = status === 'acknowledged' ? (existing.acknowledged_at || now) : existing.acknowledged_at;
  const resAt = status === 'resolved' ? now : (status === 'open' ? null : existing.resolved_at);

  db.prepare(`
    UPDATE faults
    SET status = ?, acknowledged_at = ?, resolved_at = ?, operator_note = COALESCE(?, operator_note)
    WHERE id = ?
  `).run(status, ackAt, resAt, note, faultId);

  return db.prepare('SELECT * FROM faults WHERE id = ?').get(faultId);
}

export function summarizeFaults(db) {
  const rows = db.prepare(`
    SELECT status, severity, COUNT(*) AS cnt FROM faults GROUP BY status, severity
  `).all();
  const summary = {
    total: 0,
    open: 0,
    acknowledged: 0,
    resolved: 0,
    openCritical: 0,
    openWarning: 0,
    openInfo: 0,
  };
  for (const r of rows) {
    summary.total += r.cnt;
    summary[r.status] = (summary[r.status] || 0) + r.cnt;
    if (r.status === 'open') {
      if (r.severity === 'critical') summary.openCritical += r.cnt;
      else if (r.severity === 'warning') summary.openWarning += r.cnt;
      else summary.openInfo += r.cnt;
    }
  }
  return summary;
}
