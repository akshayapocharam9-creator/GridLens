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
    -- Phase 6D Stage 2G additive migration: passive drift monitoring & shadow evaluation records
    -- Strictly advisory and kept separate from observed telemetry, faults, and live dispatch.
    CREATE TABLE IF NOT EXISTS drift_monitor_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
      data_mode TEXT NOT NULL DEFAULT 'operational_telemetry' CHECK (data_mode IN ('operational_telemetry', 'research_benchmark')),
      normalization TEXT NOT NULL,
      dc_capacity_kw REAL NOT NULL,
      window_end_ts TEXT NOT NULL,
      feature_shift_severity TEXT NOT NULL,
      error_drift_status TEXT NOT NULL CHECK (error_drift_status IN ('normal', 'warning', 'confirmed_drift', 'insufficient_data')),
      baseline_samples INTEGER NOT NULL,
      monitored_samples INTEGER NOT NULL,
      missing_samples INTEGER NOT NULL,
      active_episodes INTEGER NOT NULL,
      advisory_only INTEGER NOT NULL DEFAULT 1,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(asset_id, data_mode, normalization, window_end_ts)
    );

    CREATE INDEX IF NOT EXISTS idx_dmr_asset_created ON drift_monitor_runs(asset_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS drift_episodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER REFERENCES drift_monitor_runs(id) ON DELETE SET NULL,
      asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
      data_mode TEXT NOT NULL DEFAULT 'operational_telemetry' CHECK (data_mode IN ('operational_telemetry', 'research_benchmark')),
      detector TEXT NOT NULL,
      direction TEXT,
      kind TEXT,
      status TEXT NOT NULL,
      warning_ts TEXT,
      confirmed_ts TEXT,
      recovery_ts TEXT,
      duration_samples INTEGER NOT NULL DEFAULT 0,
      peak_stat REAL,
      thresholds_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      UNIQUE(asset_id, data_mode, detector, warning_ts)
    );

    CREATE INDEX IF NOT EXISTS idx_de_asset_status ON drift_episodes(asset_id, status);

    CREATE TABLE IF NOT EXISTS shadow_eval_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
      data_mode TEXT NOT NULL DEFAULT 'shadow_evaluation' CHECK (data_mode IN ('shadow_evaluation', 'research_benchmark')),
      operational_fallback TEXT NOT NULL DEFAULT 'seasonal_naive_24h',
      experimental_model TEXT NOT NULL,
      calibration_method TEXT NOT NULL,
      reveal_lag_hours REAL NOT NULL DEFAULT 24,
      calibration_samples INTEGER NOT NULL DEFAULT 0,
      daylight_picp REAL,
      mean_width_kw REAL,
      honest_coverage_label TEXT NOT NULL,
      adaptation_eligible INTEGER NOT NULL DEFAULT 0,
      adaptation_reason TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ser_asset_created ON shadow_eval_runs(asset_id, created_at DESC);

    -- Production hardening additive migration (v4): multi-user auth, hashed sessions, and audit log
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'operator', 'admin')),
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      action TEXT NOT NULL,
      target TEXT,
      details_json TEXT NOT NULL DEFAULT '{}',
      ip_address TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC);
  `);

  // Safe idempotent column addition for per-user assistant message isolation
  const assistantCols = db.prepare('PRAGMA table_info(assistant_messages)').all().map((c) => c.name);
  if (!assistantCols.includes('user_id')) {
    db.exec('ALTER TABLE assistant_messages ADD COLUMN user_id TEXT;');
    db.exec('CREATE INDEX IF NOT EXISTS idx_assistant_user_created ON assistant_messages(user_id, id DESC);');
  }

  // Safe idempotent column addition for account status (v5)
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userCols.includes('status')) {
    db.exec("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled'));");
  }

  db.prepare(
    `INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`
  ).run(2, 'phase6a_weather_forecasts', new Date().toISOString());
  db.prepare(
    `INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`
  ).run(3, 'phase6d_2g_reliability_shadow', new Date().toISOString());
  db.prepare(
    `INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`
  ).run(4, 'prod_auth_and_isolation', new Date().toISOString());
  db.prepare(
    `INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`
  ).run(5, 'admin_user_management', new Date().toISOString());
}
