# Dataset Provenance & Ingestion Guide

GridLens **never disguises synthetic data as live sensor feeds**.

## 1. Bundled 30-Day Microgrid Dataset (`source = 'simulated_iot'`)
Generated deterministically via `backend/src/db/seed.js` (seed `20260416`, 720 hourly intervals × 5 assets = **3,600 rows**).

### Reference Site
- **Location:** Hyderabad Microgrid Site (`17.3850° N, 78.4867° E`, `Asia/Kolkata`)
- **Assets:**
  - `PV-NORTH-01` (45 kW Mono PERC rooftop solar array)
  - `PV-SOUTH-02` (35 kW Bifacial carport canopy solar array)
  - `WT-RIDGE-01` (50 kW wind turbine, cut-in 3 m/s, rated 12 m/s, cut-out 25 m/s)
  - `BESS-MAIN-01` (40 kW / 120 kWh LiFePO₄ battery storage bank)
  - `LOAD-SITE-01` (95 kW rated 3-phase campus microgrid feeder)

### Intentionally Injected Realistic Fault Windows
To verify diagnostic detection end-to-end, `seed.js` injects 5 realistic operational anomalies:
1. `PV-SOUTH-02`: Progressive soiling / thermal derate (`soilingFactor = 0.69` in last 96 hours).
2. `WT-RIDGE-01`: Yaw misalignment window (`120–136h` before end).
3. `BESS-MAIN-01`: Enclosure HVAC cooling fault raising cell temperature above `42 °C` (`24–30h` before end).
4. `PV-NORTH-01`: Frozen/stuck telemetry sample window (`54–58h` before end).
5. `WT-RIDGE-01`: Single missing/imputed interval (`210h` before end).

## 2. Live Weather Adapter (`source = 'live_weather_open_meteo'`)
When `WEATHER_API_ENABLED=true` and outbound HTTPS is reachable, GridLens queries [Open-Meteo](https://open-meteo.com/) (no API key required) for hourly `shortwave_radiation`, `temperature_2m`, `wind_speed_10m`, and `cloud_cover`. On timeout (5s), failure, or offline environments, it automatically falls back to deterministic site climatology (`source = 'climatology_fallback'`).

## 3. Importing Real SCADA / Smart-Meter CSV Data (`source = 'user_upload'`)
Navigate to **Assets & IoT → Ingest Real CSV Telemetry**, or send `POST /api/telemetry/upload-csv`:

```csv
timestamp,power_kw,voltage_v,current_a,temperature_c,irradiance_wm2,wind_speed_ms,soc_pct
2026-12-28T06:00:00Z,12.4,414.2,30.5,32.1,420,,
2026-12-28T07:00:00Z,21.8,415.0,53.6,37.8,690,,
```

Required columns: `timestamp` (or `ts`, `date`, `datetime`) and `power_kw` (or `power`, `kw`). Duplicate timestamps are skipped; missing power values are forward-imputed and tagged `imputed`; negative generation, over-rated spikes, voltage/temp violations, and stuck runs are tagged `suspect`.

## 4. Reference Emission Factor
Default grid carbon factor: `0.716 kg CO₂/kWh` (Central Electricity Authority of India, CO₂ Baseline Database v19 weighted average reference). Adjustable in **Settings** for any country/grid operator (e.g., US EPA eGRID, UK DESNZ).
