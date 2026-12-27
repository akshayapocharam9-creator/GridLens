export function applySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS assets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('solar', 'wind', 'battery', 'load')),
      site_name TEXT NOT NULL,
      latitude REAL,
      longitude REAL,
      rated_capacity_kw REAL NOT NULL,
      energy_capacity_kwh REAL,
      nominal_voltage_v REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'degraded', 'warning', 'offline', 'maintenance')),
      commission_date TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS telemetry (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
      ts TEXT NOT NULL,
      voltage_v REAL,
      current_a REAL,
      power_kw REAL NOT NULL,
      energy_kwh REAL NOT NULL,
      temperature_c REAL,
      soc_pct REAL,
      irradiance_wm2 REAL,
      wind_speed_ms REAL,
      ambient_temp_c REAL,
      cloud_cover_pct REAL,
      expected_power_kw REAL,
      efficiency_pct REAL,
      frequency_hz REAL,
      power_factor REAL,
      data_quality TEXT NOT NULL DEFAULT 'valid' CHECK (data_quality IN ('valid', 'imputed', 'suspect', 'invalid')),
      quality_flags TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL CHECK (source IN ('simulated_iot', 'live_iot', 'user_upload', 'live_weather')),
      UNIQUE(asset_id, ts)
    );

    CREATE INDEX IF NOT EXISTS idx_telemetry_asset_ts ON telemetry(asset_id, ts);
    CREATE INDEX IF NOT EXISTS idx_telemetry_ts ON telemetry(ts);

    CREATE TABLE IF NOT EXISTS faults (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
      ts TEXT NOT NULL,
      fault_type TEXT NOT NULL,
      severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      metric_name TEXT,
      observed_value REAL,
      expected_value REAL,
      deviation_pct REAL,
      recommended_action TEXT,
      acknowledged_at TEXT,
      resolved_at TEXT,
      operator_note TEXT,
      source TEXT NOT NULL DEFAULT 'diagnostic_engine',
      UNIQUE(asset_id, ts, fault_type)
    );

    CREATE INDEX IF NOT EXISTS idx_faults_status ON faults(status, severity);
    CREATE INDEX IF NOT EXISTS idx_faults_asset ON faults(asset_id, ts);

    CREATE TABLE IF NOT EXISTS ingestion_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT,
      filename TEXT,
      source TEXT NOT NULL,
      rows_received INTEGER NOT NULL,
      rows_inserted INTEGER NOT NULL,
      rows_duplicate INTEGER NOT NULL,
      rows_imputed INTEGER NOT NULL,
      rows_suspect INTEGER NOT NULL,
      rows_rejected INTEGER NOT NULL,
      report_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS assistant_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      mode TEXT,
      context_summary TEXT,
      created_at TEXT NOT NULL
    );

    -- Phase 6A additive migration: versioned weather forecast snapshots (kept strictly separate from observed telemetry)
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS weather_forecasts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      issued_at TEXT NOT NULL,
      valid_at TEXT NOT NULL,
      lead_hours REAL NOT NULL CHECK (lead_hours >= 0),
      source TEXT NOT NULL CHECK (source IN (
        'live_weather_open_meteo',
        'archived_nwp_open_meteo_previous_runs',
        'archived_nwp_open_meteo_historical',
        'user_upload_nwp'
      )),
      model TEXT NOT NULL,
      irradiance_wm2 REAL,
      ghi_instant_wm2 REAL,
      dni_wm2 REAL,
      diffuse_wm2 REAL,
      ambient_temp_c REAL,
      cloud_cover_pct REAL,
      wind_speed_ms REAL,
      relative_humidity_pct REAL,
      precipitation_mm REAL,
      raw_variables_json TEXT NOT NULL DEFAULT '{}',
      provenance TEXT NOT NULL,
      retrieved_at TEXT NOT NULL,
      UNIQUE(site_id, model, issued_at, valid_at)
    );

    CREATE INDEX IF NOT EXISTS idx_wf_site_valid ON weather_forecasts(site_id, valid_at);
    CREATE INDEX IF NOT EXISTS idx_wf_site_model_issued ON weather_forecasts(site_id, model, issued_at);
  `);

  db.prepare(
    `INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`
  ).run(2, 'phase6a_weather_forecasts', new Date().toISOString());
}
