# GridLens Phase 6D Stage 2G — Integration Architecture & Dependency Map

- **Project identity:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Base checkpoint:** `8af92679afbbaf351ca0d75d628a5e4cb28cb608` (`checkpoint-phase6d-2f`, `checkpoint-pre-phase6d-2g`)
- **Integration stance:** Strictly **additive, advisory, and shadow-mode**. Zero rewrites of working modules; zero changes to operational dispatch control.

---

## 1. System Dependency Map

```text
Frontend Views (8 routes; hash-based SPA, zero build step)
  ├── #overview, #assets, #forecast, #storage, #faults, #assistant, #settings  (unchanged)
  └── #reliability  [NEW — frontend/src/views/reliability.js]
        └── frontend/src/api.js  (5 new typed client methods)
              └── backend/src/routes/api.js  (5 additive /api/reliability/* routes)
                    └── backend/src/services/reliabilityShadow.js  [NEW]
                          ├── scaleInvariantDrift.js   (Stage 2F — passive SPC drift)
                          ├── adaptiveCalibration.js   (Stage 2E — ACI & static conformal)
                          ├── solarPhysics.js          (Stage 2A — solar elevation)
                          ├── solarRegimes.js          (Stage 2D — causal regime labels)
                          ├── forecasting.js           (existing — read-only evaluation)
                          ├── telemetry.js             (existing — parameterized SQL)
                          ├── data/benchmarks/phase6d_stage2e_multisite_results.json (read-only)
                          └── data/benchmarks/phase6d_stage2f_results.json           (read-only)

Database (SQLite via node:sqlite, WAL mode, FK enforced)
  ├── Existing tables: assets, telemetry, faults, ingestion_runs, settings,
  │                    assistant_messages, weather_forecasts, schema_migrations
  └── Migration v3 [NEW — additive]:
        ├── drift_monitor_runs   (UNIQUE asset_id, data_mode, normalization, window_end_ts)
        ├── drift_episodes       (UNIQUE asset_id, data_mode, detector, warning_ts)
        └── shadow_eval_runs     (immutable shadow evaluation snapshots)
```

---

## 2. Preserved Operational Boundaries (Unchanged)

| Subsystem | Module(s) | Operational Boundary Enforced |
|---|---|---|
| Live dispatch optimization | `lpOptimizer.js` (HiGHS WASM `1.16.1`) | **Unchanged** — drift alerts cannot mutate dispatch |
| Dispatch fallback | `seasonal_naive_24h` | **Unchanged** — zero auto-promotion of experimental models |
| Operational forecasting | `forecasting.js` | **Unchanged** — shadow layer only reads `backtestSeries` |
| Legacy drift module | `driftMonitor.js` | **Preserved** for Stage 2E reproducibility |
| Physics & regimes | `solarPhysics.js`, `solarRegimes.js`, `regimeForecasting.js` | **Unchanged** |
| Stage 2E/2F research modules | `adaptiveCalibration.js`, `crossSiteAdaptation.js`, `dispatchReliability.js`, `scaleInvariantDrift.js` | **Unchanged** (reused as pure dependencies) |
| Physical IoT control | All endpoints | **Disabled** (`physicalControlEnabled: false`) |

---

## 3. Audit Notes (Duplication, Unused Modules & Architectural Risks)
1. **Intentional coexistence (`driftMonitor.js` vs `scaleInvariantDrift.js`):** Legacy `driftMonitor.js` remains untouched so Stage 2E benchmark scripts reproduce identically; live passive monitoring exclusively uses `scaleInvariantDrift.js`.
2. **Chart contract discipline:** `renderBarChart()` expects `{ items: [{ label, value, color, display }] }`; fixed in `reliability.js` during integration.
3. **Browser test runner absence:** `playwright` is not installed in `node_modules/` (no dependencies added in Stage 2G), so live UI testing is transparently documented as unavailable.
4. **Demo vs field data separation:** All seeded microgrid assets carry `source = 'simulated_iot'`; real-world `PVDAQ 2107` / `PVDAQ 9068` results appear strictly under `researchBenchmarks` with `strictlySeparateSites: true` and `rawDataExposed: false`.
5. **Test hygiene risk fixed:** `server.js` calls `server.close()` without `closeAllConnections()`; integration tests must drain/cancel every `fetch()` response body to prevent HTTP/1.1 keep-alive deadlocks on teardown.
