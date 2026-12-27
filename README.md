# GridLens — AI & IoT Renewable Energy Management Platform

> An industry-grade engineering evolution of the university SIP project **"Integration of AI and IoT for Smart Renewable Energy Management"**.

GridLens monitors multi-asset renewable microgrids (**Solar PV, Wind Turbines, LiFePO₄ Battery Storage, and Site Load Feeders**), validates incoming IoT telemetry, detects weather-adjusted operational faults, benchmarks AI forecasting models with strict chronological train/test splits, optimizes peak-shaving battery dispatch under tariff and physics constraints, and provides a context-grounded operator assistant with transparent offline degradation.

**No fabricated "live" telemetry.** Every view explicitly labels data provenance (`simulated_iot`, `live_iot`, `user_upload`, `climatology_fallback`, `live_weather_open_meteo`, `llm_openai`, or `rule_based_offline`).

---

## Core Capabilities

| Domain Pillar | Implemented Capability |
|---|---|
| **IoT Renewable Monitoring** | Multi-asset fleet (`PV-NORTH-01`, `PV-SOUTH-02`, `WT-RIDGE-01`, `BESS-MAIN-01`, `LOAD-SITE-01`) with voltage, current, power, energy, frequency, power factor, temperature, irradiance, wind speed, and SoC telemetry |
| **Sensor Validation & Ingestion** | REST JSON ingestion (`POST /api/telemetry/ingest`) and RFC-4180 CSV upload (`POST /api/telemetry/upload-csv`) with physical bounds checks, stuck-sensor detection, timestamp deduplication, gap auditing, and flagged imputation |
| **AI Energy Forecasting** | Strict chronological train/test split (**zero shuffling, scaler fit solely on train**) evaluating **Standardized Ridge Regression** (weather + cyclical time + lags) against **Seasonal Naive (24h)**, **Persistence (1h)**, and **24h Moving Average** — with MAE, RMSE, nMAE%, safe MAPE%, R², Skill Score, and 90% empirical prediction intervals |
| **Battery BMS & Dispatch Optimizer** | Energy-conserving charge/discharge simulation respecting SoC reserve floor/ceiling, C-rate limits, round-trip efficiency, self-discharge, Time-of-Use (ToU) vs. Flat tariffs, demand-charge-aware off-peak pre-charging, curtailment reduction, and simple payback |
| **Automated Fault Detection** | Weather-adjusted PV/wind underperformance, storm cut-out, battery critical/low SoC, BMS cell over-temperature, feeder overload, and stuck/out-of-range sensors with **6-hour anti-alert-fatigue cooldown** and `open → acknowledged → resolved` operator workflow |
| **Grounded Operator Assistant** | Context-grounded Q&A inspecting live SQLite metrics, open faults, forecast leaderboards, and dispatch results. Uses OpenAI when `OPENAI_API_KEY` is configured and cleanly falls back to a deterministic rule-based engine offline. Preserves original `POST /ai` compatibility. |
| **Reporting & Export** | CSV exports for telemetry and fault logs (with spreadsheet formula-injection neutralization) plus downloadable executive JSON audit reports |

---

## Architecture

```mermaid
flowchart LR
  subgraph Sources["Data & External Adapters"]
    SIM["Physics IoT Simulator\n(PV / Wind / BESS / Load)"]
    CSV["CSV / JSON Uploads\n& Edge IoT Gateway"]
    MET["Open-Meteo API\n(Optional Live Weather)"]
    OAI["OpenAI API\n(Optional LLM)"]
  end

  subgraph Backend["Node.js 24 Backend (Zero Runtime Deps)"]
    API["HTTP Router + Security Headers\nRate Limiter + Strict Validator"]
    ING["Sensor Validation\n& Dedup Pipeline"]
    SVC["Domain Engines:\nPhysics · Analytics · Forecasting\nFaults · Battery Optimizer · Reports"]
    AST["Grounded Assistant\n(LLM or Rule-Based Fallback)"]
    DB[("SQLite (WAL Mode)\nnode:sqlite")]
  end

  subgraph UI["Operator Web UI (ES Modules, Zero CDN)"]
    VIEWS["7 Views: Overview · Assets & IoT\nForecasting · Storage · Faults\nAssistant & Reports · Settings"]
    SVG["Interactive SVG Charts\n(Accessible + Hover Tooltips)"]
  end

  SIM --> SVC
  CSV --> ING --> DB
  MET -. "5s timeout + fallback" .-> SVC
  OAI -. "10s timeout + fallback" .-> AST
  API --> ING
  API --> SVC
  API --> AST
  SVC <--> DB
  AST <--> DB
  VIEWS --> API
  VIEWS --> SVG
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for ADRs, database schema, and security controls.

---

## Verified Benchmark Results (30-Day Seeded Physics Dataset)

All figures below were produced by running the actual code (`node backend/src/db/seed.js --reset` and `node --test tests/*.test.js`):

- **Automated test suite:** `18 / 18` tests passing in `~406 ms` (`physics`, `ingestion`, `forecasting`, `faults_optimizer`, `security_xss`, `api.integration`).
- **7-day fleet snapshot:** `3,747.2 kWh` renewable generation (`2,759.2 kWh` solar + `987.9 kWh` wind) vs `5,678.3 kWh` load → **`70.9%` renewable share**, **`2,605.7 kg CO₂` avoided**.
- **Fault queue (with 6h cooldown):** `33` actionable alerts across 6 categories (`battery_soc_critical`, `battery_soc_low`, `pv_underperformance`, `battery_overtemp`, `sensor_stuck`).
- **Forecast evaluation (`522` train / `174` held-out test hours, chronological):**

| Asset | Best Model (Ridge ML) RMSE | MAE | nMAE % | R² | Skill vs. 24h Naive |
|---|---:|---:|---:|---:|---:|
| `PV-NORTH-01` (Solar, 45 kW) | `0.639 kW` | `0.270 kW` | `0.60%` | `0.9975` | `+0.6054` |
| `WT-RIDGE-01` (Wind, 50 kW) | `0.305 kW` | `0.151 kW` | `0.30%` | `0.9989` | `+0.9667` |
| `LOAD-SITE-01` (Feeder, 95 kW) | `2.394 kW` | `1.840 kW` | `1.94%` | `0.9246` | `+0.3343` |

> **Research honesty note:** R² is high because the bundled historical dataset is generated by deterministic solar/wind physics equations with low sensor noise and exact weather covariates. Field SCADA data using noisy NWP weather forecasts typically exhibits lower R² (`~0.80–0.92` solar, `~0.65–0.85` wind). Upload real CSV logs under **Assets & IoT** to evaluate against field data.

- **7-day Battery Dispatch Optimization (120 kWh / 40 kW, ToU Tariff, 42 kW cap):**
  - Peak grid demand: `49.34 kW → 42.00 kW` (**`-7.34 kW` shaved**)
  - Curtailment / export: `520.6 kWh → 205.9 kWh` (**`314.8 kWh` absorbed**)
  - Estimated 7-day cost: `₹22,773 → ₹17,642` (**`₹5,131` saved**, `₹267,525/yr` annualized, `11.7 yr` simple payback)
  - Conversion losses: `65.2 kWh` · Equivalent full cycles: `5.17` · Additional CO₂ avoided: `142.8 kg`

---

## Quick Start (Zero External Install Required)

Requires **Node.js `>= 22.5`** (verified on **Node.js `v24.20.0`**).

```bash
# 1. Optional: copy environment configuration
cp .env.example .env

# 2. Run the automated test suite
npm test

# 3. Reset and seed the 30-day multi-asset microgrid database (3,600 rows)
npm run seed

# 4. Start the server (auto-seeds on first boot if DB is empty)
npm start
```

Open **http://127.0.0.1:5000** in your browser.

---

## Configuration (`.env`)

| Variable | Default | Purpose |
|---|---|---|
| `HOST` / `PORT` | `127.0.0.1` / `5000` | HTTP server bind address and port |
| `DB_PATH` | `./data/gridlens.db` | SQLite file path (supports `:memory:` in tests) |
| `WEATHER_API_ENABLED` | `true` | Enables live Open-Meteo irradiance/wind fetches (falls back cleanly offline) |
| `OPENAI_API_KEY` | *(empty)* | Optional OpenAI key for LLM-assisted answers (falls back cleanly to rule-based engine) |
| `OPENAI_MODEL` | `gpt-4o-mini` | OpenAI model used when key is present |
| `RATE_LIMIT_MAX_PER_MIN` | `60` | Per-IP rate limit on write, upload, and AI routes |

---

## Repository Structure

```
gridlens/
├── archive/original-sip-frontend/   # Exact untouched copy of original SIP frontend
├── backend/src/
│   ├── server.js, config.js, logger.js
│   ├── http/        (router.js, validate.js)
│   ├── db/          (database.js, schema.js, seed.js)
│   ├── routes/      (api.js — REST /api/* + legacy POST /ai)
│   └── services/    (physics, ingestion, weather, telemetry, analytics,
│                     forecasting, faults, storageOptimizer, assistant, reports)
├── frontend/
│   ├── index.html, styles/main.css
│   └── src/         (main, api, state, utils, charts, views/*)
├── docs/            (ARCHITECTURE.md, METHODOLOGY.md, DATASET_NOTES.md)
├── tests/           (6 test files, 18 automated assertions)
├── EVOLUTION.md     # Transparent Original SIP vs. GridLens Evolution audit
└── package.json
```

---

## Documentation

- [EVOLUTION.md](EVOLUTION.md) — Exact record of what came from the original SIP submission vs. what was engineered in GridLens.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Design decisions (ADRs), database schema, API catalog, security controls.
- [docs/METHODOLOGY.md](docs/METHODOLOGY.md) — Exact physics, forecasting, fault detection, battery dispatch, and carbon formulas.
- [docs/DATASET_NOTES.md](docs/DATASET_NOTES.md) — Provenance disclosure, seeded fault scenarios, CSV schema, and Open-Meteo integration.

---

## License

MIT License — see [LICENSE](LICENSE).
