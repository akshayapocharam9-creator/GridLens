# GridLens — Final Technical Architecture, Research Synthesis & SIP Submission Report

**Original Student Internship Program (SIP) Title:** *INTEGRATION OF AI AND IoT FOR SMART RENEWABLE ENERGY MANAGEMENT*
**Author:** Laxmi Pocharam
**Project:** GridLens (evolution of the archived original SIP frontend preserved byte-for-byte in `archive/original-sip-frontend/`)
**License:** MIT (`LICENSE`)
**Repository Milestone:** Final Completion Batch (`Phase 11 + Phase 12`)

---

## 1. Executive Summary & Epistemic Boundaries

GridLens evolves the original SIP concept into a full-stack renewable-energy monitoring, forecasting, battery-dispatch optimization, predictive-maintenance, and operational-reliability platform designed for microgrid operators managing **solar PV, wind turbines, LiFePO₄ battery storage, and electrical load feeders**.

Every subsystem explicitly separates **what is measured/simulated, what is forecasted causally, what is simulated in optimization, and what is experimentally evaluated in shadow mode**:

| Capability | Status | Data Provenance | Operational Safety Boundary |
|---|---|---|---|
| Web platform, API, SQLite (`v1–v5`), PWA, RBAC/CSRF/Admin UI | **Implemented & deployed** (`a5ae130` live; `Phase 8–12` local) | Operational SQLite DB | Auth enforced (`AUTH_REQUIRED=true`), `scrypt` + SHA-256 sessions |
| Default microgrid fleet (`5` assets: 2 PV, 1 Wind, 1 BESS, 1 Load) | **Implemented (simulation)** | `simulated_iot` | Clearly labeled in UI chrome and APIs; NOT field hardware |
| CSV / JSON IoT ingestion pipeline & fault rules | **Implemented** | `live_iot` / `user_upload` / `simulated_iot` | Bounds, stuck-sensor, dedup, gap audit, 6h fault cooldown |
| HiGHS WASM MILP battery optimizer (`highs@1.16.1`, MIT) | **Implemented (advisory)** | Causal `seasonal_naive_24h` fallback | `physicalControlEnabled: false` — zero inverter actuation |
| Symmetric import/export real-time safety guard | **Implemented (opt-in)** | Causal step-wise clipping/recourse | `0` import/export violations across Phase 7B & Phase 10 runs |
| Multi-horizon Ridge + GBR + local-hour EWMA + ACI (`24h` lag) | **Experimentally evaluated** | Real public datasets (separate sites) | `autoPromoted: false` — shadow mode only |
| Multi-signal Wind SCADA PdM & sensor health | **Experimentally evaluated** | `Kelmarsh WT1 2017` SCADA & stop logs | `isVerifiedFailurePrediction: false` — anomaly alignment only |
| Solar–wind diurnal complementarity | **Illustrative research** | **Separate** physical sites (`UK` vs `CA`/`CO`) | Never presented as a single co-located hybrid plant |

**Explicit Non-Claims:** GridLens does **not** claim physical utility/inverter deployment, live hardware sensor connectivity by default, verified mechanical failure-time prediction, or universally proven statistical superiority of AI forecasts over `seasonal_naive_24h` in battery dispatch economics.

---

## 2. System Architecture

```mermaid
flowchart TB
  subgraph Client["Operator PWA (Vanilla ES Modules · Zero Build Step · Zero CDN)"]
    V["9 Views: Overview · Assets & IoT · AI Forecasting · Storage & Dispatch\nFaults · Reliability & Shadow · Assistant & Reports · Settings · Admin"]
    SW["Service Worker (gridlens-shell-v1)\nStatic Shell Only · No API Caching"]
  end

  subgraph Edge["Node.js >= 22.5 HTTP Server (Single Runtime Dep: highs@1.16.1 WASM)"]
    RT["Router + Security Headers (CSP, XFO, nosniff)\nURI/Cookie Guards · X-Request-Id Sanitizer · Rate Limiter"]
    AU["Auth & RBAC Service\nscrypt · SHA-256 Sessions · CSRF Origin · Audit Log"]
  end

  subgraph Engines["Domain & Shadow Intelligence Services"]
    ING["Telemetry Ingestion &\nQuality Audit"]
    PHY["Physics & Solar Geometry\n(PV / Wind / BESS / Hay-Davies)"]
    OPT["HiGHS WASM MILP Optimizer &\nSymmetric Import/Export Guard"]
    FC["Forecasting: Ridge · GBR\nLocal-Hour EWMA · Causal ACI"]
    REL["Shadow Reliability: Scale-Invariant Drift\nPdM Risk · Multi-Asset Coordination"]
    REP["Grounded Assistant & CSV/JSON Reports\n(Formula-Injection Safe)"]
  end

  subgraph Data["Persistence & Committed Research Artifacts"]
    DB[("SQLite (WAL Mode, node:sqlite)\nMigrations v1–v5")]
    JSON[("mtime-Cached Benchmark JSONs\ndata/benchmarks/ (Raw CSVs Git-Ignored)")]
  end

  V <--> RT
  SW -. "offline shell" .-> V
  RT --> AU
  RT --> ING & PHY & OPT & FC & REL & REP
  ING & OPT & REL & REP & AU <--> DB
  FC & REL --> JSON
```

### Key Engineering Decisions
- **Minimal attack surface:** Only **one** runtime npm dependency (`highs@1.16.1`, MIT, WASM, zero native compilation, zero transitive dependencies). Frontend uses native ES modules, accessible zero-dependency SVG charts, and static-only PWA caching.
- **Database reliability (`backend/src/db/schema.js`):** Additive idempotent SQLite migrations `v1–v5` (`assets`, `telemetry`, `faults`, `ingestion_runs`, `settings`, `assistant_messages`, `weather_forecasts`, `drift_monitor_runs`, `drift_episodes`, `shadow_eval_runs`, `users`, `sessions`, `audit_log`), `WAL` journal mode, `PRAGMA busy_timeout = 5000`, foreign keys ON, and `PRAGMA wal_checkpoint(TRUNCATE)` on graceful shutdown.
- **Security hardening (`router.js`, `auth.js`, `api.js`):** Strict CSP, `X-Frame-Options: DENY`, `nosniff`, per-IP proxy-aware rate limiting, salted `scrypt` password hashing with `timingSafeEqual`, opaque 256-bit tokens hashed with SHA-256 in SQLite, `HttpOnly; SameSite=Lax` cookies (+ `Secure` in prod/HTTPS), CSRF `Origin`/`Sec-Fetch-Site` enforcement on cookie mutations, lowest-privilege `'viewer'` self-registration, protected admin role transitions (`viewer ↔ operator` only; admins cannot modify themselves or mint admins via API), redacted audit metadata, malformed URL/cookie `URIError` guards returning clean `400`/`200`, sanitized `X-Request-Id`, and formula-injection escaping on CSV exports.
- **Read-path performance:** `mtime`+`size`-keyed in-memory JSON caching in both `backend/src/routes/api.js` (intelligence endpoints) and `backend/src/services/benchmarksApi.js` (`/api/benchmarks`), eliminating repeated disk reads and JSON parses while preserving live freshness when artifacts change.

---

## 3. Datasets & Provenance (Strictly Separate Physical Sites)

Raw dataset files under `data/raw/` are **excluded from Git**. Only reproducible preparation scripts, manifests, and compact derived summaries are committed.

| Track | Source & Identifier | Location / Specs | Licence / Attribution |
|---|---|---|---|
| **Wind SCADA** | Kelmarsh Wind Farm Turbine 1 (`2017`), DOI `10.5281/zenodo.16807551` | UK · `2,050 kW` rated · hourly (`≥5/6` valid 10-min samples) + stop/warning logs | CC BY 4.0 (manifest: `kelmarsh_wt1_2017_manifest.json`) |
| **Solar Site 1** | NREL PVDAQ System `2107` (`2024`), DOI `10.25984/1846021` | Arbuckle, CA · `893 kW DC` / `704.8 kW AC`, fixed `25° S` | Public NREL PVDAQ (manifest: `pvdaq_2107_2024_manifest.json`) |
| **Solar Site 2** | NREL PVDAQ System `9068` (`2024-01 → 2025-04`), DOI `10.25984/1846021` | Kersey, CO · `4,738 kW DC` / `3,820 kW AC`, single-axis tracker | Public NREL PVDAQ (manifest: `pvdaq_9068_2024_2025_manifest.json`) |
| **Archived NWP** | Open-Meteo Previous Runs (`day1` lead), GFS / ICON / ECMWF | Causally aligned `issued_at <= valid_at - 24h` | Open-Meteo historical forecast attribution |
| **Demo Microgrid** | Built-in physics simulator (`backend/src/db/seed.js`) | `PV-NORTH-01`, `PV-SOUTH-02`, `WT-RIDGE-01`, `BESS-MAIN-01`, `LOAD-SITE-01` | Explicitly marked `simulated_iot` |

*Note on PVDAQ 9068 coverage:* Because data spans `2024-01 → 2025-04`, **Summer 2024 lies in train/validation**, leaving **3 out-of-sample seasons** (Autumn 2024, Winter 2024–25, Spring 2025). No 4th out-of-sample summer season is fabricated.

---

## 4. Methodology & Verification Standards

- **Purged chronological splits:** Train, validation, and held-out test partitions never overlap, with explicit purge gaps matching the `24h` forecast/calibration horizon so no target leaks across boundaries.
- **Strict causality & prefix invariance:** Every weather forecast satisfies `issued_at <= decision_ts` (`24h` lead in historical benchmarks); adaptive calibration (`ACI`) and local-hour EWMA enforce a **`24h` feedback reveal lag** so future observations cannot affect current predictions or interval widths.
- **Statistical discipline:** Paired daily dispatch deltas use two-sided **Wilcoxon signed-rank** tests with documented zero-difference tolerance, **3-day circular moving-block bootstrap** confidence intervals (`2,000` resamples), and **global Holm-Bonferroni** multiple-comparison correction across each experiment's full comparison family (`Holm-8`, `Holm-9`, etc.).
- **Promotion gate:** Operational replacement of `seasonal_naive_24h` requires statistically significant (`adjP < 0.05`) positive dispatch value **and** cross-site consistency. No experimental model cleared both gates; therefore **`autoPromoted: false`** everywhere.

---

## 5. Consolidated Experimental Results (Verbatim from Committed JSONs)

### 5.1 Multi-Horizon Direct Forecasting (Phase 8, `phase8_forecast_pdm_results.json`)
| Site / Asset | Horizon | `seasonal_naive_24h` RMSE | `ridge_direct` RMSE | `gbr_direct` RMSE | `ensemble_ridge_gbr` RMSE |
|---|---:|---:|---:|---:|---:|
| Kelmarsh WT1 (Wind) | 1h | 772.62 kW | 242.15 kW | 243.44 kW | **241.96 kW** |
| Kelmarsh WT1 (Wind) | 6h | 770.01 kW | 481.86 kW | 483.20 kW | **481.40 kW** |
| Kelmarsh WT1 (Wind) | 24h | 763.89 kW | 626.43 kW | 632.71 kW | **626.14 kW** |
| PVDAQ 2107 GFS (Solar) | 1h | 85.41 kW | 70.61 kW | 65.29 kW | **64.92 kW** |
| PVDAQ 2107 GFS (Solar) | 6h | 85.60 kW | 70.77 kW | 65.43 kW | **65.07 kW** |
| PVDAQ 2107 GFS (Solar) | 24h | 85.60 kW | 71.06 kW | 65.43 kW | **65.14 kW** |

### 5.2 Adaptive Conformal Inference (`24h` lag) & Cross-Site Dispatch (Phase 8B, `phase8b_aci_dispatch_results.json`)
- **Calibration (`90%` daylight target):** ACI (`336h` window, `γ = 0.02`, `24h` lag) calibrated `ridge_direct` (`88.2%` / `89.7%`), `gbr_direct` (`87.5%` / `89.2%`), and `ensemble_ridge_gbr` (`87.7%` / `89.4%`) on **both** `PVDAQ 2107` and `PVDAQ 9068`. `ensemble_local_hour_ewma` achieved **`419.53 kW` RMSE / `205.58 kW` MAE** and **`89.7%` ACI daylight PICP** on `PVDAQ 9068` (best solar error in the suite).
- **Critical cross-site finding:** On `PVDAQ 2107` autumn (`1,152h / 48d`), `ridge_direct` beat naive by **`+$60.39` (`Holm-8 = 0.0056`)** — yet collapsed **`-$203.35`** on `PVDAQ 9068` winter (`1,152h / 48d`), proving why single-site statistical wins must **not** trigger auto-promotion. Across the same winter window, `ensemble_local_hour_ewma` achieved **`+$27.43`** vs naive (`Holm-8 = 1.0`, `0` violations).

### 5.3 Multi-Season Guarded Dispatch (`PVDAQ 9068`, Phase 7D, `phase7d_multiseason_dispatch_results.json`)
| Season (Hours / Days) | `nwp_ridge_legacy_point` | `nwp_ridge_envelope_clamped` | `nwp_ridge_local_hour_ewma` | Global Holm-9 `adjP` |
|---|---:|---:|---:|---:|
| Autumn 2024 (240h / 10d) | +\$56.58 | +\$56.58 | +\$46.87 | 1.0000 |
| Winter 2024–25 (1,152h / 48d) | -\$187.08 | -\$187.08 | **+\$12.94** | 1.0000 |
| Spring 2025 (504h / 21d) | +\$632.91 | +\$632.93 | +\$622.71 | 1.0000 |

### 5.4 Wind SCADA Predictive Maintenance, Multi-Asset & Unified Dispatch (Batch 2, `batch2_unified_results.json`)
- **Phase 8C (`Kelmarsh WT1`, `4,325` eval hrs):**
  - Phase 8 baseline: `17 TP / 1 FP / 36 FN` (`94.4%` precision, `32.1%` recall, `0.479` F1).
  - Phase 8C `rotor_stall_only` / `windy_zero_only`: `7 TP / 0 FP` (**`100.0%` precision, `0.00%` FPR**, `13.2%` recall).
  - Phase 8C `high_precision` / `balanced_fusion`: `23 TP / 17 FP / 30 FN` (`57.5%` precision, **`43.4%` recall**, **`0.495` F1**, `0.40%` FPR). Sensor health score: **`99.9 / 100`**.
- **Phase 9 Diurnal Complementarity (*separate sites*):** `Kelmarsh + 2107`: `r = +0.7249`, `46.2%` variance smoothing, `12/12` night hrs ≥ 20% wind CF. `Kelmarsh + 9068`: `r = +0.6428`, `46.3%` variance smoothing, `11/11` night hrs ≥ 20% wind CF. *(Positive `r` reflects UTC-hour wind vs local `UTC-7` solar alignment.)*
- **Phase 10 Unified Guarded Dispatch (`0` violations across all 4 blocks, `Holm-8`):**
  - `ensemble_local_hour_ewma`: `2107_autumn` **`+$29.06`**, `9068_autumn` **`+$30.19`**, `9068_winter` **`+$20.07`**, `9068_spring` **`+$633.30`** (cumulative **`+$712.62`**, `4/4` blocks; all `Holm-8 = 1.0`).
  - `aci_gated_ensemble_ewma`: `+$9.34`, `+$16.36`, `-$4.37`, **`+$665.32`** (cumulative **`+$686.65`**, `3/4` blocks; all `Holm-8 = 1.0`).

---

## 6. Reproducible Verification & Local Runbook

```bash
# Node.js >= 22.5 required (verified on Node.js v24.20.0)
npm install           # installs highs@1.16.1 (WASM, MIT)
npm run check         # node --check backend/src/server.js
npm test              # runs full node --test suite (tests/*.test.js)
npm run seed          # seeds 30-day simulated_iot microgrid into SQLite
npm start             # starts HTTP + PWA server on http://127.0.0.1:5000
```

---

## 7. Known Limitations, Unsuccessful Experiments & Future Scope

- **Unsuccessful / non-significant hypotheses (kept honestly documented):**
  - Trailing 14-day performance-ratio adaptation degraded Stage 2B accuracy and was rejected.
  - Static split conformal intervals severely under- or over-covered across seasonal shifts (`65.8%–95.1%`) before causal ACI was introduced.
  - No single forecast model achieved both cross-site consistency and global Holm-adjusted statistical superiority over `seasonal_naive_24h` in battery dispatch economics.
- **Unresolved limitations:**
  - Default seeded fleet runs `simulated_iot` demonstration telemetry (not physical field sensors).
  - `PVDAQ 9068` lacks a held-out summer season (`2024-01 → 2025-04`).
  - Solar–wind complementarity uses separate physical sites in different countries and timezones.
  - Live browser automation screenshots of the newest Batch 2 UI cards were not re-captured locally (Playwright is not installed in `devDependencies`).
  - Public Railway deployment runs on a zero-cost tier with volume/credit limits and does not guarantee commercial SLA uptime.
- **Future scope:** Co-located hybrid solar+wind+BESS dataset validation, extending `PVDAQ 9068` with Summer 2025 actuals, MQTT/Modbus hardware gateway pilot, stochastic/CVaR MILP using calibrated ACI intervals directly inside dispatch constraints, and multi-site turbine SCADA generalization beyond Kelmarsh WT1.
