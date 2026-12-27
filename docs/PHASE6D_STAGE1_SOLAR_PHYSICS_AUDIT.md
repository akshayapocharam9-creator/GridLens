# GridLens Phase 6D Stage 1 — Physics-Informed Solar Forecasting Audit

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Baseline commit:** `bdd4a00` (`checkpoint-phase6c-r2`)
- **Primary dataset:** NREL PVDAQ 2023 Solar Data Prize — System `2107` (*Farm Solar Array*, Arbuckle, CA, `38.996306° N, -122.134111° W`, `893 kW DC`, `CC-BY-4.0`, DOI `10.25984/1846021`)
- **Audit scope:** Strictly read-only inspection. No source files, models, benchmarks, archives, or Git history modified.

---

## 1. Existing Architecture Findings

| Module | Current Solar Implementation | Gaps for Phase 6D |
|---|---|---|
| [physics.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/physics.js) | `computeCellTemperature(ambientTempC, irradianceWm2, noctC=45)` (NOCT), `computeSolarPowerKw` (`tempCoeffPerC = -0.004/°C`, `inverterEfficiency = 0.96`, `soiling = 0.97`, `mismatch = 0.98`, clamps `[0, ratedCapacityKw]`). | No **solar position** (elevation/azimuth), no **GHI→POA transposition** (Perez/Hay-Davies/isotropic), no **AC inverter clipping ceiling** separate from `ratedCapacityKw` DC (`DC/AC > 1.0`), no wind-cooled cell-temp model (Faiman/Sandia). |
| [benchmarkForecast.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/benchmarkForecast.js) | `computeSolarElevationDeg(tsMs, latDeg, lonDeg)` (NOAA approximate solar elevation for `< -2° → 0 kW` night clamp). | Computes **elevation only** — no solar **azimuth** or angle-of-incidence (`cos θ_i`). |
| [forecasting.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/forecasting.js) | Ridge regression on standardized features (`irradiance`, `temp`, `cloud`, `wind`, lags, cyclical time); `forwardHorizon` uses `computeSolarPowerKw` with `null`-safety guard. | Assumes linear map from raw horizontal irradiance to AC power; no tilt/azimuth geometry or clipping saturation. |
| [weather.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/weather.js) | Live Open-Meteo Forecast API client fetching `shortwave_radiation`, `shortwave_radiation_instant`, `direct_normal_irradiance`, `diffuse_radiation`, `temperature_2m`, `wind_speed_10m`, `cloud_cover`. | Does **not** pass site `tilt` / `azimuth` or request `global_tilted_irradiance` (`GTI`) yet. |
| [nwpBenchmark.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/nwpBenchmark.js) | Purged 3-way A/B/C day-ahead Ridge evaluator feeding raw horizontal `ghi_instant_wm2`, `ghi_wm2`, `dni_wm2`, `dhi_wm2`, `temp`, `cloud`, `wind` + lags + calendar. | Feeds **untransposed horizontal GHI** directly into linear Ridge trained in spring/summer — causing severe autumn low-sun underprediction bias. |
| [lpOptimizer.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/backend/src/services/lpOptimizer.js) | Track B converts causal `weather_forecasts` irradiance directly via `computeSolarPowerKw` using asset `rated_capacity_kw`. | Passes horizontal GHI as if it were tilted POA; no asset `tilt`/`azimuth`/`ac_capacity_kw` metadata fields. |

---

## 2. PVDAQ System `2107` Available Measurements & Authoritative Metadata

Inspected directly from untouched `data/raw/pvdaq_2107/2107_system_metadata.json` and `data/benchmarks/pvdaq_2107_2024_hourly.csv`:

### 2.1 Physical System Configuration (Verified from Raw Metadata)
- **Mount (`Mount 0`, `mnt_fss_1`, Schletter ground-mount):** **`tracking: "f"` (fixed-tilt)**, **`tilt: 25.0°`**, **`azimuth: 180.0°` (due South)**. *(Note: Phase 6A did not inspect `Mount 0` deeply and therefore treated array orientation as unconfirmed.)*
- **Modules:** Hyundai **`HiS-M310TI`** (`mono-Si`, `310 W` class; `120` modules/entry, `893.0 kW DC` rated).
- **Inverters:** **`24` listed ABB `TRIO-27.6-TL-OUTD-S1B` string inverter entries** (`24 × 27.6 kW = 662.4 kW` nominal AC).
  - **Empirical discrepancy to investigate:** Observed `2024` hourly AC meter peak is **`704.80 kW`** (`p99.5 = 691.84 kW`, `p99 = 686.08 kW`, `11` hours `> 700 kW`). Possible causes: undocumented additional inverter, AC overload allowance (~`6–7%`), or meter scaling. Never hard-clamp to `662.4 kW` without verifying; calibrate effective AC ceiling strictly from **training-period** data (or `705 kW` sensitivity).

### 2.2 Measured vs. Derived vs. Unavailable Channels

| Variable | Status in `2107` Raw Metadata | Present in `2024` Hourly CSV? | Notes |
|---|---|---|---|
| **Revenue-grade AC power (kW)** | **Measured** (`meter_revenue_grade_ac_output_meter_149578`, 15-min) | **Yes** (`power_kw`, `7,343/7,343` complete) | `max = 704.80 kW`, `1,159` hrs `> 500 kW`, `471` hrs `> 600 kW`. |
| **DC power (kW)** | **Not precomputed** (`0` `dc_power` channels); `inv_XX_dc_current` (A) & `inv_XX_dc_voltage` (V) exist per inverter | **No** | Derivable only by pulling full inverter-level raw files (`V × I`). |
| **Plane-of-Array (POA) irradiance (W/m²)** | **Measured** (`poa_irradiance_o_149574`, 5-min) | **Yes** (`6,953/7,343` hrs complete) | `max = 1,061.01 W/m²`, `95` hrs `> 1,000 W/m²`. |
| **Global Horizontal Irradiance (GHI)** | **Unavailable** (`0` on-site sensors) | **No** | Only available via NWP (`ghi_instant_wm2`, `ghi_wm2`). |
| **Ambient temperature (°C)** | **Measured** (`ambient_temperature_o_149575`, °F → °C) | **Yes** | `20` raw missing readings. |
| **Module temperature (°C)** | **Unavailable** (`0` sensors) | **No** | Must be **derived** (NOCT or wind-cooled Faiman model). |
| **Wind speed (m/s) & direction (°)** | **Measured** (`wind_speed_o_149576` mph → m/s, `wind_direction_o_149577`) | Wind speed **Yes** | `2,777` raw missing wind readings. |

---

## 3. Exact Root Cause of Phase 6C Solar Forecasting Bias

### 3.1 Seasonal Horizontal-GHI vs. `25°`-South-Tilted-POA Geometry Flip
Measured monthly daytime averages (`POA > 50` and `GFS GHI_instant > 50 W/m²`):

| Month | `n` | Obs. POA (W/m²) | GFS GHI (W/m²) | `POA / GHI` Ratio | Bias `GHI - POA` (W/m²) | Mean `P_ac` (kW) |
|---|---:|---:|---:|---:|---:|---:|
| `2024-01` | 90 | `349.2` | `267.3` | **`1.306`** | **`-81.9`** | `263.2` |
| `2024-02` | 244 | `431.5` | `362.1` | `1.192` | `-69.5` | `321.6` |
| `2024-03` | 321 | `483.5` | `440.2` | `1.098` | `-43.2` | `363.1` |
| `2024-04` | 336 | `568.4` | `558.4` | **`1.018`** | `-10.0` | `411.8` |
| `2024-05` | 373 | `612.8` | `662.0` | `0.926` | `+49.2` | `439.9` |
| `2024-06` | 370 | `589.1` | `679.7` | **`0.867`** | **`+90.7`** | `401.6` |
| `2024-07` | 383 | `573.7` | `659.9` | `0.869` | `+86.3` | `390.1` |
| `2024-08` | 352 | `595.9` | `634.6` | `0.939` | `+38.7` | `381.9` |
| `2024-09` | 328 | `611.3` | `547.9` | `1.116` | `-63.4` | `375.4` |
| `2024-10` | 291 | `565.0` | `425.5` | **`1.328`** | **`-139.5`** | `373.0` |

### 3.2 Diurnal Azimuth Signature (Clear-Sky Days)
- **Summer morning (`2024-06-15T14:00Z`, `0%` cloud):** Sun rises in the NE (behind a south-facing `25°` tilted array), giving **`POA / GHI = 0.389`** (`79.0` vs `203.1 W/m²`), rising smoothly to `0.997` at solar noon (`19:00Z`).
- **Autumn morning (`2024-10-15T16:00Z`, `2%` cloud):** Low sun in the SE hits the `25°` tilted plane more directly than horizontal ground, giving **`POA / GHI = 1.645`** (`450.6` vs `273.9 W/m²`) and **`1.357` at noon** (`915.3` vs `674.6 W/m²`).

### 3.3 Secondary Contributor: Late-Summer Yield Dip (Soiling / Derate)
Clear high-POA yield (`POA > 700 W/m²`):
- `2024-01`: `0.685 kW/(W/m²)` (`14.5°C`) · `2024-04`: `0.690` (`22.7°C`) · `2024-06`: `0.664` (`30.2°C`) · `2024-07`: `0.652` (`33.3°C`) · **`2024-09`: `0.597` (`30.7°C` — notable late-summer dip, likely agricultural dust/soiling or temporary string/inverter outage)** · `2024-10`: `0.640` (`28.1°C`).
This explains why **even perfect transposition** cannot eliminate non-weather performance drift (soiling, inverter trips) without recent causal residual/ratio adaptation!

---

## 4. Feasibility Assessment of Physics-Informed Components

| Component | Feasibility | Notes & Scientific Assumptions |
|---|---|---|
| **Solar position (elevation + azimuth)** | **High (trivial, zero deps)** | Deterministic NOAA/SPA-lite approximation from `(tsMs, lat, lon)`. Pure geometry — **zero weather leakage**. |
| **GHI → POA transposition** | **High (using NWP `DNI + DHI + GHI`)** | Because Phase 6A already archived **`dni_wm2` and `dhi_wm2`** alongside `ghi_instant_wm2` (all three NWP centers!), we can compute physically exact **Hay-Davies or isotropic sky transposition** on `tilt = 25°`, `azimuth = 180°` using **zero external API calls** (pure offline math!). Albedo assumption: `ρ = 0.2` (standard grass/soil, sensitivity `0.15–0.25`). Also note Open-Meteo `global_tilted_irradiance_previous_day1` (`tilt=25, azimuth=0` in Open-Meteo convention where `0 = South`) can serve as an independent cross-check! |
| **Direct/diffuse decomposition** | **Not required for archived NWP** | `dni_wm2` and `dhi_wm2` are already directly provided in `pvdaq_2107_2024_nwp_hourly.csv`. (Keep Erbs model only as fallback if a live feed lacks DNI/DHI.) |
| **Panel tilt/azimuth config** | **Verified (`25° / 180°`)** | Directly read from `2107_system_metadata.json` (`Mount 0`). Add optional `tiltDeg`, `azimuthDeg`, `acCapacityKw` fields cleanly per asset/config (never hardcode `2107` orientation onto other sites!). |
| **Temperature-dependent efficiency** | **High** | Replace fixed NOCT with Faiman (ambient temp + wind speed) vs. NOCT ablation. Keep `tempCoeffPerC` documented for Hyundai `mono-Si` (~`-0.0038` to `-0.0040 / °C`). |
| **PV clipping & inverter limit** | **Medium-High** | Model soft/hard AC cap `min(P_ac_raw, P_ac_max)` calibrated strictly on **training-period** data (do not guess past `662.4 kW` vs. observed `704.80 kW`!). Note: the `500 kW` Phase 6C export cap creates **battery dispatch clipping**, distinct from `~705 kW` **inverter clipping**. |
| **Causal hour-ending vs. instant alignment** | **Already verified** | `shortwave_radiation_instant` aligns at `+0h` (`r = 0.9228`). Check whether archived `dni_wm2` / `dhi_wm2` are hour-ending means — **important subtle check**: if `dni`/`dhi` are hour-ending while `ghi_instant` is instantaneous, fetch `direct_normal_irradiance_instant_previous_day1` & `diffuse_radiation_instant_previous_day1` (or test both transparently) so transposition `cos θ_i` matches the **exact solar position timestamp**! |

---

## 5. Proposed Phase 6D Architecture (Minimal, Reusable, Zero Duplicate System)

1. **`backend/src/services/solarPhysics.js`** (new pure, zero-dependency module):
   - `computeSolarPosition(tsMs, latDeg, lonDeg)` → `{ elevationDeg, zenithDeg, azimuthDeg }` (180° = South, clockwise from North).
   - `computeAngleOfIncidenceCos(solarPos, tiltDeg, surfaceAzimuthDeg)` → `cos θ_i`.
   - `transposeToPoa({ ghiWm2, dniWm2, dhiWm2, solarPos, tiltDeg, surfaceAzimuthDeg, albedo = 0.2, model = 'hay_davies' })` → `{ poaTotalWm2, poaBeamWm2, poaDiffuseWm2, poaGroundWm2 }` (also supports `'isotropic'` ablation).
   - `computeFaimanCellTempC(ambientTempC, poaWm2, windSpeedMs)` alongside existing `computeCellTemperature` (`physics.js`).
   - `convertNwpToPvAcKw({ poaWm2, ambientTempC, windSpeedMs, dcCapacityKw, acCeilingKw, derateFactor })` reusing existing `computeSolarPowerKw` logic + AC ceiling.
2. **Reuse Phase 6C-r1's strictly contiguous `1,154`-hour timeline & hard runtime causality assertions** (zero timeline gaps, zero future-issued leaks, zero changes to Phase 5/6A/6B/6C-r1/6C-r2 files!).
3. **Training-only calibration & bias correction:**
   - Fit `derateFactor` (capturing real soiling/wiring/mismatch/degradation vs. nameplate) and optional linear/affine residual bias correction **strictly on the training partition (`targetMs <= tEndMs`)**!
   - Also test an optional **strictly causal trailing performance-ratio (PR) tracker** (e.g., trailing 7-day clear-sky/midday `actual / predicted` ratio using **only past hours `<= originMs - 1h`**) to adapt cleanly to late-summer soiling dips like `2024-09` (`0.597`)!

---

## 6. Leakage-Safe Evaluation Strategy & Controlled Comparison

- **Exact same purged chronological splits & contiguous `1,154`-hour test window (`2024-09-15T05:00Z → 2024-11-02T06:00Z`)** as Phase 6C-r1 so every metric and dispatch dollar compares **1-to-1**!
- **All parameters** (derate factor, Ridge weights, bias correction, AC ceiling, conformal interval quantiles) fit strictly on `train` (or `val` for intervals).
- **Zero future observations** or observed target-hour POA in operational models.
- **Controlled 5-tier model comparison** (separately for **`gfs_seamless`**, **`icon_seamless`**, and **`ecmwf_ifs025`** — plus Open-Meteo `GTI` cross-check if fetched cleanly):
  1. `seasonal_naive_24h` *(Phase 6B/6C baseline)*
  2. Existing `history_only_ridge_24h` *(Phase 5)*
  3. Existing raw horizontal-GHI `nwp_ridge_24h` *(Phase 6A/6C baseline)*
  4. **Physics-informed GHI→POA conversion** (zero ML fit beyond training-only scalar `derateFactor` + `AC` ceiling)
  5. **Physics-informed POA + training-only Ridge / bias correction** *(and optional trailing-PR soiling adaptation ablation)*
  - Plus **Oracle Diagnostic** (`observed POA + temp`, strictly labeled non-operational).

### Required Metrics (Forecasting + Dispatch Value)
- Aggregate: **MAE**, **RMSE**, **nMAE%**, **R²**, **Skill vs. `seasonal_naive_24h`**
- Diagnostic bias: **overall bias**, **bias by month/season**, **bias by solar-elevation bin** (`0–15°`, `15–30°`, `30–45°`, `45°+`), **transposed-POA vs. measured-POA MAE/RMSE/bias** (isolating transposition accuracy from PV conversion accuracy!)
- Decision-relevant metrics: **`>500 kW` clipping-event precision, recall, and F1**
- **Phase 6C-r1 MILP dispatch value:** **Net Value (USD)**, **curtailment avoided (kWh)**, **Value Captured vs. Naive %**

### Objective Acceptance Criteria (Do NOT Assume Physics Wins!)
Phase 6D succeeds **scientifically** if evaluated honestly against all criteria; an implementation is promoted as the new default **only if** it beats raw-GHI NWP Ridge on the controlled held-out `1,154`-hour test window on **all three** primary checks:
1. **Irradiance transposition check:** Transposed `POA_hat` reduces autumn (`Sep–Oct`) bias vs. measured `POA` by **≥ 50%** compared to raw horizontal `GHI_instant` (`-139.5 W/m²` in Oct → target `|bias| < 70 W/m²`).
2. **Forecast & clipping check:** Reduces overall `RMSE` **or** cuts `>500 kW` clipping-hour bias magnitude below `30 kW` and raises clipping recall from `45.7–53.6%` to **≥ 70%** across all 3 NWP centers.
3. **Dispatch-value check:** Improves Track A pure real-data MILP net value over raw-GHI NWP Ridge (`$12,813–$12,824`) **and** targets matching or beating `seasonal_naive_24h` (`$12,934.03`) with zero causal/constraint violations.

---

## 7. Risks, Unresolved Questions & Implementation Sequence

- **Risks / unresolved items:**
  1. **`dni_wm2` / `dhi_wm2` timestamp convention:** Currently archived as Open-Meteo preceding-hour means (hour-ending); verify whether `direct_normal_irradiance_instant_previous_day1` & `diffuse_radiation_instant_previous_day1` are available before finalizing transposition so `cos θ_i` matches the exact beam-radiation timestamp!
  2. **Inverter nominal vs. observed peak discrepancy:** `24` listed ABB `TRIO-27.6-TL` (`662.4 kW`) vs. observed `704.80 kW` peak — verify count/rating in raw inverter CSVs before locking AC ceiling.
  3. **Late-summer soiling/outage dip (`2024-09`: `0.597 kW/(W/m²)` vs `0.690` in April):** Pure static physics conversion will still overpredict September unless paired with causal trailing PR adaptation (test as explicit ablation!).
  4. **Transposition model error at low sun (`cos θ_i → 0`):** Guard `cos θ_z` (`zenith > 85°`) against division-by-zero blow-ups in `R_b = cos θ_i / cos θ_z` (standard cap `R_b <= 5` or switch to diffuse-only below `5°` elevation!).
- **Recommended implementation sequence (awaiting approval):**
  1. Check availability of `*_instant_previous_day1` for DNI/DHI (and optional `global_tilted_irradiance_previous_day1` cross-check) without touching existing Phase 6A raw files.
  2. Add `backend/src/services/solarPhysics.js` + unit tests (solar geometry, Hay-Davies vs. isotropic, low-sun `R_b` safety, Faiman temp, AC clipping).
  3. Run controlled 5-tier PVDAQ `2107` forecasting + Track A contiguous `1,154`-hour MILP dispatch ablation (preserving all Phase 5–6C-r2 JSONs untouched; output to `data/benchmarks/phase6d_solar_physics_results.json`).
  4. Promote to Track B (`lpOptimizer.js` / asset metadata) **only if** acceptance criteria are met; otherwise report negative/mixed findings honestly.

---

*No existing source files, models, benchmarks, or archives were modified. Git working tree holds only this new audit document.*
