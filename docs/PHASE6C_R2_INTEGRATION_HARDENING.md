# GridLens Phase 6C-r2 — Track B Live Site-Scoped NWP Integration Hardening

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Baseline commit:** `6944812` (`checkpoint-phase6c-r1`)
- **Scope:** Track B hardening only. Track A (`scripts/run_phase6c_dispatch_benchmark.js`, `data/benchmarks/phase6c_nwp_dispatch_results.json`) and all Phase 5 / 6A / 6B benchmark files remain **unchanged**.

---

## 1. Hardening Changes Implemented

### 1.1 Explicit Partial-Coverage Forecast Modes (`lpOptimizer.js`)
Every `POST /api/storage/optimize` response now classifies `weatherContext.forecastMode` strictly into:
- `full_causal_nwp` — `100%` of horizon hours covered by fresh, coordinate-validated causal NWP. (`forecastBasis`: `'causal_nwp_weather_forecasts_plus_naive_load'`, backward-compatible.)
- `partial_causal_nwp_with_fallback` — `> 0%` and `< 100%` covered; remaining hours explicitly fall back to causal 24h seasonal-naive. (`forecastBasis`: `'partial_causal_nwp_with_fallback'` — never labeled full NWP.)
- `causal_seasonal_naive_fallback` — `0%` NWP covered; past telemetry fallback used. (`forecastBasis`: `'causal_24h_seasonal_naive_no_future_leakage'`.)
- `no_valid_forecast` — neither causal NWP nor past history available.

Exposed metadata inside `rollingForecastMilp.weatherContext`:
`siteId`, `forecastMode`, `usedCausalNwp`, `totalHorizonHours`, `nwpCoveredHours`, `fallbackHours`, `nwpCoveragePct`, `models`, `sources`, `issuedAtTimestamps` (distinct sorted ISO strings, capped at latest 25), `issuedAtRunCount`, `maxForecastAgeHours`, `maxSiteDistanceKm`, `rejectedStaleCount`, `rejectedCoordMismatchCount`, `maxObservedDistanceKm`, `coordValidationStatus`.

### 1.2 Decision-Time Forecast Freshness (`maxForecastAgeHours`)
- Default **`maxForecastAgeHours = 48`** (configurable `1..720` via `POST /api/storage/optimize`).
- Age is computed strictly relative to each rolling dispatch decision timestamp (`(originMs - issuedMs) / 3_600_000`), **never** wall-clock `Date.now()`.
- Optional `minIssuedAt` parameter added to `getCausalForecast` in `backend/src/services/weatherStore.js`.
- Stale rows (`ageHours > maxForecastAgeHours`) are rejected and counted in `rejectedStaleCount`.

### 1.3 Site Coordinate Validation (`haversineDistanceKm`)
- Added geodesic `haversineDistanceKm(lat1, lon1, lat2, lon2)` in `backend/src/services/weatherStore.js`.
- Default threshold **`maxSiteDistanceKm = 50`** (configurable `1..500`): accommodates NWP mesoscale grid spacing (e.g., 0.25° ECMWF ~28 km) while rejecting mismatched cities/regions (e.g., Arbuckle CA vs. Hyderabad ~12,700 km).
- Materially mismatched forecast rows are rejected (`rejectedCoordMismatchCount`, `coordValidationStatus: 'mismatch_rejected'`). Another site's weather is never substituted.
- Legitimate sites without configured coordinates (`siteLatitude: 'none', siteLongitude: 'none'`) continue operating via exact `site_id` scoping and report `coordValidationStatus: 'unconfigured_site_coords'` honestly.

### 1.4 Storage API & UI (`api.js`, `storage.js`)
- `POST /api/storage/optimize` accepts optional `maxForecastAgeHours`, `maxSiteDistanceKm`, `siteLatitude`, `siteLongitude` while preserving full backward compatibility.
- `frontend/src/views/storage.js` distinguishes `Full Causal NWP`, `Partial Causal NWP + Fallback (X%)`, `Causal Seasonal-Naive Fallback`, and `No Valid Forecast`, surfaces `coordValidationStatus` and rejection counts when non-zero, and explicitly states *"Simulation only — no physical battery control."*

---

## 2. Adversarial Verification Results

New test file [phase6c_r2_hardening.test.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/tests/phase6c_r2_hardening.test.js) verified:
- `100%` NWP coverage (`full_causal_nwp`, `issuedAtTimestamps`, `coordValidationStatus: 'verified'`).
- Partial NWP coverage (1h-lead test → exact `47` causal points, `partial_causal_nwp_with_fallback`).
- Zero NWP coverage (`causal_seasonal_naive_fallback`, `no_nwp_rows`).
- Stale forecasts (`72h` lead rejected under `maxForecastAgeHours: 48`; accepted under `80`, proving decision-time relativity).
- Future-issued forecasts rejected cleanly.
- Wrong-site (`pvdaq_2107`) and case-mismatched (`DEFAULT_SITE`) forecasts isolated.
- Coordinate mismatches (~`12,700 km` Arbuckle vs. Hyderabad) rejected (`mismatch_rejected`).
- Missing/unconfigured site coordinates handled gracefully (`unconfigured_site_coords`).
- Multiple forecast models isolated (`nwpModel: 'model_b'` selects strictly `['model_b']`).
- Haversine geodesic distance accuracy (`0 km`, `~111.19 km/deg`, `~12,700 km` Hyd→Arbuckle).

---

## 3. Regression & Integrity Results

- **Full Node test suite:** **`47 / 47` passed** (`3.69 s`).
- **Preserved files unchanged vs. `6944812`:**
  - `scripts/run_phase6c_dispatch_benchmark.js`: **UNCHANGED**
  - `data/benchmarks/phase6c_nwp_dispatch_results.json`: **UNCHANGED**
  - `data/benchmarks/benchmark_results.json`: **UNCHANGED**
  - `data/benchmarks/nwp_benchmark_results.json`: **UNCHANGED**
  - `data/benchmarks/phase6b_dispatch_results.json`: **UNCHANGED**
- **Original SIP archive SHA-256:** Exact match (`app.js`, `index.html`, `style.css`).
- **Raw-data ignore check:** `data/raw/` verified ignored via `.gitignore:10`.
- **Real headless Chrome Storage & Dispatch regression:** Passed (`rollingLoaded: true`, `hasFallbackBadge: true`, `hasNoPhysicalCtrl: true`, `hasCoordStatus: true`, `hasValid: true`, `scheduleRows: 24`, `oracle`: `hasOracleBadge: true`, `hasReconciled: true`, zero overflow at 1440px/768px/390px, `errors: []`, `csp: []`).

## 4. Files Changed
- **Modified:** `backend/src/services/weatherStore.js`, `backend/src/services/lpOptimizer.js`, `backend/src/routes/api.js`, `frontend/src/views/storage.js`
- **Added:** `tests/phase6c_r2_hardening.test.js`, `docs/PHASE6C_R2_INTEGRATION_HARDENING.md`

## 5. Remaining Limitations
- Sites without configured `latitude`/`longitude` cannot run geodesic coordinate validation and rely on exact `site_id` scoping (`coordValidationStatus: 'unconfigured_site_coords'`).
- Track B converts causal NWP irradiance/wind via deterministic physics models rather than a site-trained bias-corrected ML model, and keeps electrical load on causal 24h seasonal-naive fallback.
- Simulation-only decision support; no physical battery control or hardware actuation.
