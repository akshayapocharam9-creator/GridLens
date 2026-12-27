# GridLens Architecture & Design Decisions

## Architectural Principles
1. **Zero unnecessary infrastructure:** Node.js HTTP server + embedded SQLite (`node:sqlite`) replaces external DB servers, containers, or microservices while remaining genuinely persistent and relational.
2. **Offline-first resilience:** Every view, chart, forecast, simulation, and rule-based diagnostic works with zero internet access and zero API keys. External integrations (**Open-Meteo** weather, **OpenAI** LLM) are optional adapters with strict timeouts and explicit fallback badges.
3. **Traceability & honesty:** Data provenance (`simulated_iot`, `live_iot`, `user_upload`, `climatology_fallback`, `live_weather_open_meteo`, `llm_openai`, `rule_based_offline`) is carried end-to-end from storage to API responses to UI badges.

## Key Architecture Decision Records (ADRs)

### ADR-001: Zero-Dependency Node.js 24 Runtime Core
- **Context:** The original SIP frontend relied on unpinned external CDNs, and Windows native builds for packages like `better-sqlite3` frequently break setup for reviewers and students.
- **Decision:** Use Node.js 24 built-in modules (`node:http`, `node:sqlite`, `node:test`, `node:crypto`, native `fetch`) and zero-dependency ES module SVG charts on the frontend.
- **Trade-offs:** Slightly more custom router/chart code in exchange for instant reproducible execution, zero supply-chain bloat, zero CDN failures, and clean offline testing.

### ADR-002: Strict Chronological Forecasting Without Leakage
- **Decision:** All forecast evaluations sort hourly observations chronologically, compute lag features (`t-1`, `t-24`) strictly from past rows, fit feature scalers (`mean`, `std`) **solely** on the training partition, and report multiple baseline comparisons alongside standardized Ridge Regression.

### ADR-003: Anti-Alert-Fatigue Fault Cooldown
- **Decision:** Suppress duplicate `open` faults for the same `(asset_id, fault_type)` within a 6-hour rolling window. During testing on a 30-day dataset, this reduced alert queue noise from 178 repetitive rows down to 33 distinct actionable events.

### ADR-004: Demand-Cap-Aware Off-Peak Battery Charging
- **Decision:** Automated testing revealed that blind off-peak pre-charging can push night demand *above* the daytime peak, increasing monthly demand charges. Off-peak charging is strictly bounded by `max(0, peakShaveTargetKw - netLoadKw)`.

## Relational Schema (`backend/src/db/schema.js`)
- `assets`: Renewable, storage, and feeder inventory (`solar`, `wind`, `battery`, `load`) with capacity, voltage, coordinates, and JSON metadata.
- `telemetry`: Time-series sensor readings (`UNIQUE(asset_id, ts)`) with electricals (`V, I, P, E, f, PF`), environment (`irradiance, wind_speed, ambient_temp, cloud_cover`), BMS (`soc_pct, temperature_c`), weather-adjusted `expected_power_kw`, `data_quality`, `quality_flags`, and `source`.
- `faults`: Automated alerts (`UNIQUE(asset_id, ts, fault_type)`) with severity, observed/expected delta, recommended action, and operator workflow timestamps.
- `ingestion_runs`: Audit log of every CSV/JSON ingestion batch.
- `settings`: Persisted site location, tariffs, emission factor, and fault thresholds.
- `assistant_messages`: Grounded Q&A history with execution mode metadata.

## Security Model
- **XSS Prevention:** All dynamic UI HTML passes through `escapeHtml()` or uses `textContent`. Chat messages never interpolate untrusted HTML.
- **CSP & HTTP Headers:** `default-src 'self'`, `script-src 'self'`, `object-src 'none'`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`.
- **SQL Injection:** 100% parameterized prepared statements (`?` placeholders).
- **Path Traversal:** Static file server resolves absolute paths and enforces `candidate.startsWith(resolvedRoot + path.sep)`.
- **CSV Formula Injection:** Exported cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` are prefixed with `'`.
- **Rate Limiting & Payload Caps:** Per-IP sliding-window limiter (default 60 req/min) on write/upload/AI routes; 2–5 MB body limits.
- **Secrets Management:** API keys loaded solely from environment / gitignored `.env`. Never logged or returned to clients.

## REST API Surface
| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/health` | Service, DB, AI mode, weather toggle, open fault count |
| `GET` | `/api/overview?hours=168` | Fleet KPIs, energy balance, data quality, aligned hourly series |
| `GET` | `/api/assets`, `/api/assets/:id` | Asset inventory, latest snapshot, quality audit, recent faults |
| `GET` | `/api/telemetry?assetId=...&limit=...` | Time-series readings for selected asset |
| `POST` | `/api/telemetry/ingest` | JSON single/batch IoT ingestion with validation |
| `POST` | `/api/telemetry/upload-csv` | CSV upload with validation, dedup, and audit log |
| `GET` | `/api/ingestion/runs` | Recent ingestion run history |
| `POST` | `/api/simulator/tick` | Advance continuous physics IoT simulator by 1 interval |
| `GET` | `/api/weather` | Open-Meteo live irradiance/wind forecast or offline fallback |
| `GET` | `/api/forecast?assetId=...` | Chronological multi-model evaluation + 24h forward horizon |
| `POST` | `/api/storage/simulate` | Battery BMS & ToU/Flat dispatch simulation |
| `GET` / `PATCH` | `/api/faults`, `/api/faults/:id` | Filter fault queue and acknowledge/resolve/reopen |
| `GET` / `POST` | `/api/assistant/history`, `/api/assistant` | Grounded assistant chat & persisted history |
| `POST` | `/ai` | Legacy compatibility shim matching original SIP frontend |
| `GET` / `PATCH` | `/api/settings` | Read/persist site, tariff, carbon, and threshold settings |
| `GET` | `/api/reports/audit`, `telemetry.csv`, `faults.csv` | JSON executive report and CSV exports |
