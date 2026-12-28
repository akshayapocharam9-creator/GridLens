# GridLens — AI & IoT Renewable Energy Management Platform

> An industry-grade software engineering and research evolution of the university SIP project **"Integration of AI and IoT for Smart Renewable Energy Management"**.

**Live Demo (Railway, Free/Trial Tier):** [https://gridlens-production-3cc8df39.up.railway.app](https://gridlens-production-3cc8df39.up.railway.app) · **Health Check:** [`/api/health`](https://gridlens-production-3cc8df39.up.railway.app/api/health)

GridLens monitors multi-asset renewable microgrids (**Solar PV, Wind Turbines, LiFePO₄ Battery Storage, and Site Load Feeders**), validates incoming IoT telemetry, detects weather-adjusted faults, evaluates forecasting models on **both** a 30-day physics demo and **real-world public renewable datasets** (`Kelmarsh WT1 2017`, `NREL PVDAQ 2107`, `NREL PVDAQ 9068`), optimizes battery dispatch with a **HiGHS WASM MILP solver**, and monitors drift & forecast reliability in **advisory/shadow mode**.

**Zero fabricated "live" claims.** Every view explicitly separates measured/simulated observations, causal forecasts, advisory simulations, and analytical economic assumptions (`simulated_iot`, `live_iot`, `user_upload`, `climatology_fallback`, `live_weather_open_meteo`, `llm_openai`, `rule_based_offline`, `experimental_shadow`).

---

## Core Capabilities (9 Views — 8 Operator + Admin)

| View | Route | Implemented Capability |
|---|---|---|
| **Overview** | `#overview` | Microgrid KPIs, renewable share, CO₂ avoided, hourly generation vs. load & SoC charts, fleet PR/CF table |
| **Assets & IoT** | `#assets` | Asset telemetry inspector (`PV-NORTH-01`, `PV-SOUTH-02`, `WT-RIDGE-01`, `BESS-MAIN-01`, `LOAD-SITE-01`), RFC-4180 CSV & JSON ingestion pipeline, bounds/stuck-sensor checks, deduplication, gap auditing |
| **AI Forecasting** | `#forecast` | Strict chronological splits comparing **Ridge Regression** vs. **Seasonal Naive (24h)**, **Persistence (1h)**, and **24h Moving Average** — plus real-world **Kelmarsh wind** & **PVDAQ 2107/9068 solar** benchmarks, Phase 8 Ridge/GBR/Ensemble, Phase 8B ACI (`24h` lag), and Phase 10 unified guarded dispatch (`GET /api/benchmarks`, `/api/intelligence/*`) |
| **Storage & Dispatch** | `#storage` | Three explicit modes: **Rule-Based Simulation**, **Forecast-Aware 24h Rolling HiGHS MILP (`highs@1.16.1`, WASM MIT)**, and **Perfect-Foresight Oracle Diagnostic** with binary charge/discharge & grid mutex, reserve floor, degradation cost, curtailment penalties, and opt-in **Phase 7B Symmetric Import/Export Safety Guard** |
| **Faults & Maintenance** | `#faults` | Weather-adjusted PV/wind underperformance, storm cut-out, BMS SoC/thermal alerts, overload & stuck-sensor diagnostics with 6h cooldown and `open → acknowledged → resolved` workflow |
| **Reliability & Shadow** | `#reliability` | **Advisory/shadow mode only:** scale-invariant SPC drift monitoring, 4-state episode lifecycle, causal **ACI** (`24h` lag), cross-site adaptation gate, Phase 7B–9 safety/multi-season/PdM/coordination cards, and **4-layer epistemic decision explanation** |
| **Assistant & Reports** | `#assistant` | Context-grounded Q&A inspecting live SQLite metrics (OpenAI when configured, deterministic offline fallback otherwise; preserves legacy `POST /ai`), CSV exports with formula-injection neutralization, and JSON executive audit reports |
| **Settings** | `#settings` | Persisted site coordinates, ToU/flat tariffs, demand charge, CO₂ emission factor (`0.716 kg/kWh` CEA baseline), currency, and fault thresholds |
| **Administration** | `#admin` | Strictly admin-only user role management (`viewer ↔ operator`, never self-escalation) and paginated, redacted security audit logs |

---

## Architecture

```mermaid
flowchart LR
  subgraph Sources["Data & External Adapters"]
    SIM["Physics IoT Simulator\n(PV / Wind / BESS / Load)"]
    CSV["CSV / JSON Uploads\n& Edge IoT Gateway"]
    MET["Open-Meteo API\n(Optional Live / Archived NWP)"]
    OAI["OpenAI API\n(Optional LLM)"]
  end

  subgraph Backend["Node.js >= 22.5 Backend (1 Runtime Dep: highs@1.16.1 WASM)"]
    API["HTTP Router · Security Headers\nRate Limiter · Strict Validator"]
    ING["Sensor Validation &\nDedup Pipeline"]
    SVC["Domain Engines:\nPhysics · Solar Physics · Forecasting\nFaults · HiGHS MILP · Reports"]
    SHD["Advisory Shadow Layer:\nScale-Invariant Drift · ACI · Adaptation Gate\n4-Layer Decision Explanation"]
    DB[("SQLite (WAL Mode)\nnode:sqlite · Migrations v1–v5")]
  end

  subgraph UI["Operator Web UI (Vanilla ES Modules, Zero CDN, Zero Build Step)"]
    VIEWS["8 Views: Overview · Assets & IoT · AI Forecasting\nStorage & Dispatch · Faults · Reliability & Shadow\nAssistant & Reports · Settings"]
    SVG["Accessible Zero-Dep SVG Charts"]
  end

  SIM --> SVC
  CSV --> ING --> DB
  MET -. "5s timeout + fallback" .-> SVC
  OAI -. "10s timeout + fallback" .-> API
  API --> ING
  API --> SVC
  API --> SHD
  SVC <--> DB
  SHD <--> DB
  VIEWS --> API
  VIEWS --> SVG
```

---

## Verified Research & Engineering Highlights (Phases 2–10)

- **Automated test suite:** **`104 / 104` tests passing** (`0` failed, `0` skipped, `~6.5 s` via `node --test`) across **32 test files** covering physics, ingestion, forecasting, HiGHS MILP optimization, symmetric grid safety, seasonal dusk calibration, predictive maintenance, ACI, multi-asset coordination, URI/cookie hardening, RBAC/CSRF/admin UI, XSS, and real-world benchmark integrity.
- **Real-world public benchmarks (strictly separated sites; raw data git-ignored):**
  - **Wind:** Kelmarsh Wind Farm Turbine 1, 2017 (`DOI 10.5281/zenodo.16807551`)
  - **Solar Site 1:** NREL PVDAQ System `2107` — Arbuckle, CA (`893 kW DC`, fixed `25° S`, `DOI 10.25984/1846021`)
  - **Solar Site 2:** NREL PVDAQ System `9068` — Kersey, CO (`4,738 kW DC`, single-axis tracker, `16` months `2024-01 → 2025-04`, `DOI 10.25984/1846021`)
- **Adaptive Conformal Inference (Stage 2E, Gibbs & Candès 2021, `24h` causal lag):** Hit **`CALIBRATED_within_3pp_daylight`** on **`4 / 4`** site × NWP tracks (`87.9%–89.7%` vs `0 / 4` for static split conformal at `65.8%–95.1%`).
- **Scale-Invariant Drift Detection (Stage 2F):** Eliminated fixed-kW alarm blow-up (`52 → 166 → 202` legacy alarms across `1 / 5 / 10 MW` → **`1` identical deduplicated episode** for CUSUM, normalized PH, EWMA, and scale ratio). On `4.7 MW PVDAQ 9068`, alarms dropped **`2,243 → 10` normalized PH episodes (`−99.6%`)**.
- **Cross-Site Adaptation (Stage 2F):** Identified the physical cause of tracker ↔ fixed-tilt asymmetry (`2.28×` shoulder-hour `CF/GHI` ratio). Prior-anchored Ridge (`9068 → 2107`) recovered **`77.6%` of full-data skill in `7 days`** (`83.03 → 70.11 kW`) and **`98.7%` in `60 days`** (`65.94 kW` vs full `65.69 kW`).
- **Phases 7–10 (Safety Guard, Multi-Season, PdM & Unified Dispatch):**
  - **Symmetric Grid Safety Guard (Phase 7B):** Enforces both import and export caps with BMS limits (`0` export and `0` import violations across `12/12` Phase 7B and `4/4` Phase 10 site-season runs; opt-in toggle in `#storage`).
  - **Multi-Season & Ensemble + Local-Hour EWMA + ACI (Phases 7C–8B):** On `PVDAQ 9068` (`4,975h`, Autumn/Winter/Spring), `ensemble_local_hour_ewma` achieved `419.53 kW` RMSE / `205.58 kW` MAE with `89.7%` ACI daylight PICP; ACI calibrated `Ridge`, `GBR`, and `Ensemble` across both `PVDAQ 2107` and `9068`. Critically, `ridge_direct` beat naive on `2107` autumn (`+$60.39`, `Holm-8 = 0.0056`) yet collapsed `-$203.35` on `9068` winter — proving why cross-site gates prevent premature auto-promotion.
  - **Multi-Signal Wind SCADA PdM & Sensor Health (Phase 8C):** Out-of-sample `Kelmarsh WT1 2017` evaluation (`4,325` hrs) achieved `100%` precision (`0%` FPR) on `rotor_stall` / `windy_zero`, and `57.5%` precision / **`43.4%` recall** (`0.4946` F1, `0.40%` FPR) with `balanced_fusion` (sensor health **`99.9 / 100`**). Strictly `isVerifiedFailurePrediction: false`.
  - **Multi-Asset Coordination & Diurnal Complementarity (Phase 9):** Live SQLite coordination (`GET /api/intelligence/batch2`) computes self-consumption, ramp smoothing, battery–net-load correlation, and cross-asset anomalies; illustrative *separate-site* diurnal comparison (`Kelmarsh` UK vs `PVDAQ` CA/CO) reports `46.2%–46.3%` variance smoothing (`r = +0.64 to +0.72` due to UTC vs local alignment).
  - **Unified Phase 10 Dispatch (`batch2_unified_results.json`):** `ensemble_local_hour_ewma` beat `seasonal_naive_24h` on `4/4` blocks (`+$29.06`, `+$30.19`, `+$20.07`, `+$633.30`; cumulative `+$712.62`, `0` violations); `aci_gated_ensemble_ewma` hit `+$665.32` in Spring. All global **Holm-8** adjusted p-values are `1.0` (`autoPromoted: false`).
- **Honest Operational Boundary:** Neither physics-informed nor NWP-informed point forecasts delivered Holm-Bonferroni-significant MILP dispatch **wins** over `seasonal_naive_24h` across `PVDAQ 2107` or `PVDAQ 9068`. Accordingly, **GridLens keeps `seasonal_naive_24h` as its operational fallback**, keeps all new reliability/adaptation modules in **advisory/shadow mode only**, and issues **no physical battery control commands**.

---

## Quick Start

Requires **Node.js `>= 22.5`** (verified on **Node.js `v24.20.0`**). Single runtime dependency: **`highs@1.16.1`** (MIT, WASM).

```bash
# 1. Install runtime dependency (HiGHS WASM MILP solver)
npm install

# 2. Optional: copy environment configuration
cp .env.example .env

# 3. Run the full automated test suite (104 tests)
npm test

# 4. Seed (or reset) the 30-day multi-asset microgrid SQLite database
npm run seed

# 5. Start the server (auto-seeds on first boot if DB is empty)
npm start
```

Open **http://127.0.0.1:5000** in your browser.

### Suggested First-Time Walkthrough
1. **Overview (`#overview`)** — Inspect fleet KPIs, renewable share, and click **Simulate IoT Tick**.
2. **Assets & IoT (`#assets`)** — Select solar/wind/battery/load assets, inspect quality audits, or paste/upload a CSV.
3. **AI Forecasting (`#forecast`)** — Compare demo models alongside real-world **Kelmarsh wind** and **PVDAQ 2107 solar** benchmarks.
4. **Faults (`#faults`)** — Filter alerts and transition one through `open → acknowledged → resolved`.
5. **Storage & Dispatch (`#storage`)** — Compare Rule-Based Simulation vs. **Forecast-Aware Rolling MILP** vs. **Perfect-Foresight Oracle**.
6. **Reliability & Shadow (`#reliability`)** — Inspect scale-invariant drift status, switch normalization modes, persist an advisory snapshot, review ACI calibration vs. static intervals, and test the **4-layer Decision Explanation** inspector.
7. **Assistant & Reports (`#assistant`)** — Ask a grounded question and export CSV or JSON audit reports.
8. **Settings (`#settings`)** — Adjust site coordinates, tariffs, CO₂ factor, or fault thresholds and reload to confirm SQLite persistence.

---

## Configuration (`.env`)

| Variable | Default | Purpose |
|---|---|---|
| `HOST` / `PORT` | `127.0.0.1` / `5000` | HTTP server bind address and port |
| `DB_PATH` | `./data/gridlens.db` | SQLite file path (supports `:memory:` in tests) |
| `WEATHER_API_ENABLED` | `true` | Optional live Open-Meteo irradiance/wind fetches (falls back cleanly offline) |
| `OPENAI_API_KEY` | *(empty)* | Optional OpenAI key (falls back cleanly to rule-based offline engine) |
| `OPENAI_MODEL` | `gpt-4o-mini` | OpenAI model used when key is configured |
| `RATE_LIMIT_MAX_PER_MIN` | `60` | Per-IP rate limit on write, upload, AI, and explanation routes |

---

## Documentation Index

- **Final SIP Submission & Technical Synthesis:** [docs/FINAL_SIP_ARCHITECTURE_AND_RESULTS.md](docs/FINAL_SIP_ARCHITECTURE_AND_RESULTS.md)
- **Origin & Integrity:** [EVOLUTION.md](EVOLUTION.md) · `archive/original-sip-frontend/` (byte-for-byte SHA-256 preserved)
- **Core Design:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/METHODOLOGY.md](docs/METHODOLOGY.md) · [docs/DATASET_NOTES.md](docs/DATASET_NOTES.md)
- **Real-World Benchmarks & Optimization:** [PHASE4_BENCHMARK_REPORT.md](docs/PHASE4_BENCHMARK_REPORT.md) · [PHASE6B_OPTIMIZER_REPORT.md](docs/PHASE6B_OPTIMIZER_REPORT.md) · [PHASE6C_R2_INTEGRATION_HARDENING.md](docs/PHASE6C_R2_INTEGRATION_HARDENING.md)
- **Stage 2A–2G Research & Integration:** [Stage 2A](docs/PHASE6D_STAGE2A_SOLAR_PHYSICS.md) · [Stage 2B](docs/PHASE6D_STAGE2B_SOLAR_FORECAST_BENCHMARK.md) · [Stage 2C](docs/PHASE6D_STAGE2C_DISPATCH_ROBUSTNESS.md) · [Stage 2D](docs/PHASE6D_STAGE2D_RESEARCH_REPORT.md) · [Stage 2E](docs/PHASE6D_STAGE2E_RESEARCH_REPORT.md) · [Stage 2F](docs/PHASE6D_STAGE2F_RESEARCH_REPORT.md) · [Stage 2G Architecture](docs/PHASE6D_STAGE2G_ARCHITECTURE.md) · [Stage 2G Validation](docs/PHASE6D_STAGE2G_VALIDATION_REPORT.md)

---

## Install GridLens as an App (Cross-Platform PWA)

GridLens is an installable Progressive Web App with a standalone display shell, custom `192 px` / `512 px` / maskable / iOS icons, safe static-only Service Worker (`gridlens-shell-v1`), update notifications, and honest offline messaging (**live telemetry, forecasting, and optimization are never cached or faked offline**).

- **Android (Chrome):** Open the live URL → tap **Install GridLens** (or Chrome menu `⋮` → *Install app* / *Add to Home screen*).
- **iPhone / iPad (Safari):** Open in Safari → tap **Share** → **Add to Home Screen** → **Add**.
- **Windows (Chrome / Edge):** Click **Install GridLens** in the top bar (or the install icon in the address bar; in Edge: *Apps → Install this site as an app*).
- **macOS (Safari / Chrome):** In Safari: *File → Add to Dock…*. In Chrome: click the install icon in the address bar.

*(GridLens is distributed as a browser-installable PWA — it is not published to the Apple App Store or Google Play Store.)*

---

## Known Limitations
- Default seeded fleet telemetry is `simulated_iot` demonstration data (not live field hardware).
- The public Railway deployment runs on a **zero-cost Free/Trial hosting tier** (`1` replica with a `/data` SQLite persistent volume). Availability depends on provider limits and credits.
- Live headless Chromium verification for the newest local Batch 2 cards was not run locally because Playwright is not installed in `node_modules/`.
- Physical IoT battery control is intentionally disabled (`physicalControlEnabled: false`).

## Author

**Author:** Laxmi Pocharam

Original Student Internship Program (SIP) project: **Integration of AI and IoT for Smart Renewable Energy Management.**

## License

MIT License — see [LICENSE](LICENSE).
