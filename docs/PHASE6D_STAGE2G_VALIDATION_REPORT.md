# GridLens Phase 6D Stage 2G — Validation, Security & Data-Integrity Report

- **Base commit:** `8af92679afbbaf351ca0d75d628a5e4cb28cb608` (`checkpoint-phase6d-2f`, `checkpoint-pre-phase6d-2g`)
- **Automated test run:** **`75 / 75` passed** (`0` failed, `0` skipped, `5.10 s` total; focused Stage 2G suite `2 / 2` passed in `2.07 s`).

---

## 1. End-to-End Test Matrix

| Validation Scenario | Status | Evidence |
|---|---|---|
| Synthetic demo data (`overview`, `drift`, `shadow`, `explain`) | **PASS** | `stage2g_integration.test.js` (HTTP 200 across all 5 `/api/reliability/*` endpoints, 5 fleet assets) |
| `PVDAQ 2107` research summary (no raw rows/paths) | **PASS** | `legacyRawKwAlarms = 135`, `strictlySeparateSites = true`, `rawDataExposed = false` |
| `PVDAQ 9068` research summary (no raw rows/paths) | **PASS** | `legacyRawKwAlarms = 2243`, `stdBaselinePhEpisodes = 10`, `calibrationMatrix.length = 8` |
| Missing telemetry (`power_kw: null`) | **PASS** | Skipped cleanly inside residual stream without crashing or corrupting state |
| Stale observations (`> 3h` old) | **PASS** | `detectTelemetryFreshnessAndQuality()` emits `stale_telemetry_*` warning |
| Sensor anomalies (`power_kw: -999`, `invalid`/`suspect`) | **PASS** | Excluded from residual stream & flagged in `dataQuality.warnings` |
| Distribution shifts (injected step underperformance) | **PASS** | Detected as `confirmed_drift` / `warning` with deduplicated episodes |
| Uncalibrated forecast intervals | **PASS** | Explicit `honestCoverageLabel`, `revealLagHours = 24`, `calibrationSamples`, and `lowSampleWarning` reported |
| Incomplete / single-season target adaptation | **PASS** | `evaluateAdaptationEligibility()` rejects `< 168h` (`rejected_insufficient_samples`) and `< 2` seasons (`rejected_seasonally_unrepresentative`) |
| Forecast service non-applicable asset (`BESS-MAIN-01`) | **PASS** | Returns HTTP `200` advisory JSON with `shadowModeOnly: true` (no crash) |
| Database restart & recovery (SQLite WAL file) | **PASS** | Persisted drift + shadow runs survive close & reopen; `schema_migrations` includes versions `2` and `3`; duplicate `persist=1` returns same `persistedRunId` |
| Live battery dispatch boundary (`lpOptimizer.js`) | **PASS** | `POST /api/storage/optimize` returns `highs@1.16.1 (WASM, MIT)`, `rollingForecastMilp.isOracleDiagnostic = false`, `validationViolations = 0`, `perfectForesightOracle.isOracleDiagnostic = true`; `operationalFallback = 'seasonal_naive_24h'` |
| Parameter validation & SQL injection safety | **PASS** | Unknown asset → `404`; invalid `normalization=raw_kw` → `400`; `' OR 1=1 --` → `404`; `batterySocPct: 250` → `400` |
| Filesystem path / secret leak check | **PASS** | Verified zero `OneDrive` / `C:\` strings in `/api/reliability/overview` response |
| XSS & CSV formula-injection regressions | **PASS** | Existing `tests/security_xss.test.js` passes; `reliability.js` escapes all dynamic values with `escapeHtml()` |
| **Live headless browser / responsive visual checks** | **NOT RUN (Tooling Unavailable)** | `node_modules/playwright` is not installed in this repository, and no new dependencies were installed per task instructions. HTML/CSS/SVG code was reviewed statically (`.sr-only` added, responsive grid/table wrappers reused). |

---

## 2. Known Limitations (Honest Disclosure)
1. **No browser automation run:** Real Chromium rendering, keyboard tab-order, and mobile viewport screenshots for the new `#reliability` view have **not** been verified in Stage 2G because Playwright is absent.
2. **Demo telemetry only on live DB:** Seeded fleet telemetry (`PV-NORTH-01`, `PV-SOUTH-02`, `WT-RIDGE-01`, `BESS-MAIN-01`, `LOAD-SITE-01`) is `simulated_iot` demonstration data (168h default in tests). Low sample warnings (`lowSampleWarning: true`) trigger automatically whenever shadow backtest length `< 40`.
3. **No live field validation or battery control:** Physical IoT control remains disabled (`physicalControlEnabled: false`), no experimental model is auto-promoted, and `seasonal_naive_24h` remains the operational fallback.
4. **Test-suite teardown note:** `backend/src/server.js` does not invoke `server.closeAllConnections()`, so HTTP integration tests must explicitly consume or cancel every `fetch()` response body.
