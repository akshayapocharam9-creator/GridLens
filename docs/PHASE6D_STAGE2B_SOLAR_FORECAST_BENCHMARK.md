# GridLens Phase 6D Stage 2B — Controlled Physics-Informed Solar Forecast Benchmark

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Starting commit / tag:** `e06c099` (`checkpoint-phase6d-2a`, built on `bdd4a00` / `checkpoint-phase6c-r2`)
- **Stage 2B scope:** Decision 1 instantaneous NWP retrieval, Decision 2 AC ceiling sensitivity, controlled Evaluation A (transposition), Evaluation B (AC forecasting), and Track A MILP dispatch validation on the exact contiguous `1,154`-hour Phase 6C-r1 timeline. **Stage 2C and live Track B optimizer changes have NOT been started.**
- **Artifacts:**
  - Machine-readable results: [phase6d_solar_physics_results.json](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/phase6d_solar_physics_results.json)
  - Instantaneous NWP fetcher: [fetch_pvdaq_2107_nwp_phase6d.py](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/scripts/fetch_pvdaq_2107_nwp_phase6d.py)
  - Instantaneous NWP manifest: [pvdaq_2107_2024_nwp_phase6d_manifest.json](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/data/benchmarks/pvdaq_2107_2024_nwp_phase6d_manifest.json)
  - Benchmark script: [run_phase6d_solar_physics_benchmark.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/scripts/run_phase6d_solar_physics_benchmark.js)

---

## 1. Decision 1 — Instantaneous Archived NWP Provenance

Retrieved from **Open-Meteo Previous Runs API** (`https://previous-runs-api.open-meteo.com/v1/forecast`, `tilt=25`, `azimuth=0` [South in Open-Meteo convention], `2024-01-01` → `2024-11-02`, UTC) into a **separate git-ignored directory** `data/raw/nwp_open_meteo/phase6d/`:

- Variables (`W/m²`, instantaneous at `valid_at`, nominal `issued_at = valid_at - 24h`):
  - `direct_normal_irradiance_instant_previous_day1`
  - `diffuse_radiation_instant_previous_day1`
  - `global_tilted_irradiance_instant_previous_day1` *(strictly independent cross-check ONLY — never fed into `transposeToPoa()` or any AC model)*
- Phase 6A raw JSON files under `data/raw/nwp_open_meteo/` were verified **byte-for-byte unchanged**:
  - `gfs_seamless`: `e7dbd6c24859c333…`
  - `icon_seamless`: `ea331b2234aca4cd…`
  - `ecmwf_ifs025`: `a3729778925de616…`

| Model | Grid `(lat, lon)` | Raw Bytes | Raw SHA-256 Prefix | Non-Null / Total | Coverage | First → Last Valid (UTC) |
|---|---|---:|---|---:|---:|---|
| `gfs_seamless` | `(38.99907, -122.133705)` | `248,867` | `6b47a42db3816275…` | `6,924 / 7,368` | `93.97%` | `2024-01-19T12:00Z → 2024-11-02T23:00Z` |
| `icon_seamless` | `(39.011097, -122.20646)` | `248,135` | `8867bab4a442b5c5…` | `6,924 / 7,368` | `93.97%` | `2024-01-19T12:00Z → 2024-11-02T23:00Z` |
| `ecmwf_ifs025` | `(39.0, -122.25)` | `251,079` | `2456591b977f7ae5…` | `5,792 / 7,368` | `78.61%` | `2024-03-06T16:00Z → 2024-11-02T23:00Z` |

- Derived file: `data/benchmarks/pvdaq_2107_2024_nwp_phase6d_instant.csv` (`2,790,852` bytes, `19,640` rows, `100%` of returned rows have all 3 variables complete, SHA-256 `08c533737f143b7afebb3605b77b9da375285e4dc19c66fca630be9a1c794b45`).
- Licensing: Weather data **CC BY 4.0** (Open-Meteo, NOAA GFS, DWD ICON, ECMWF IFS). Free Open-Meteo API is **non-commercial only**.
- **Strict completeness safeguard (no Stage 2A code modified):** `solarPhysics.js`'s `transposeToPoa()` allows partial inputs (filling omitted components with `0` and flagging `missing_*`). Stage 2B therefore enforces `classifyTranspositionInput()` **before** calling `transposeToPoa()`, rejecting any record missing `ghi_instant`, `dni_instant`, or `dhi_instant`, or containing negative values.

---

## 2. Decision 2 — Inverter Capacity Discrepancy & AC Ceiling Sensitivity

- Metadata (`2107_system_metadata.json`): `24` module groups × `120` Hyundai `HiS-M310TI` (`2,880 × 310 W = 892.8 kW DC`, listed `893.0 kW DC`), `24 × ABB TRIO-27.6-TL-OUTD-S1B` (`662.4 kW` nominal AC).
- **Per-inverter CSV limitation:** Although `120` inverter channels exist in the metadata catalog (`inv_01_ac_power_inv_149583` … `inv_24`), **per-inverter CSV files are NOT present** under `data/raw/pvdaq_2107/`; only the aggregate 15-minute revenue meter (`2107_meter_15m_data_2024.csv`) is available.
- **Aggregate 15-min meter evidence:** `16,391` positive readings; **`893` intervals `> 662.4 kW`** and **`76` intervals `> 700 kW`**, plateauing cleanly at **`705.28–705.92 kW`** (`2024-05-23`, `2024-05-25`, `2024-10-27`, `2024-10-29`). No manufacturer equipment rating above `662.4 kW` is claimed.
- **Three separately identified AC ceiling scenarios** (kept strictly separate from the `500 kW` grid export cap):
  - **Scenario A — Listed nominal:** `662.4 kW` (`manufacturer_metadata_nominal`).
  - **Scenario B — Training-calibrated effective ceiling (primary):** **`704.80 kW`** (`max` of `3,460` complete hourly training readings `<= 2024-07-29T03:00Z`; `p99.9 = 703.68`, `p99.5 = 696.32`, `p99 = 691.68`; `165` train hours `> 662.4 kW`, `10 > 700 kW`). Zero validation or test data touched.
  - **Scenario C — Empirical sensitivity:** `705.0 kW` (`empirical_sensitivity_assumption_not_verified_rating`).

---

## 3. Evaluation A — Irradiance Transposition vs. Measured PVDAQ POA

Held-out test window (`2024-09-15T05:00Z → 2024-11-02T06:00Z`): `1,154` clock hours → `515` night hours (`elevation <= 0°`), **`113` missing observed POA hours** (`9.79%` missing rate), **`0` incomplete NWP hours**, **`526` daylight hours evaluated**.

| Model | `raw GHI_instant` (MAE / RMSE / Bias) | `isotropic` instant (MAE / RMSE / Bias) | `hay_davies` instant (MAE / RMSE / Bias) | `hay_davies` Ph6A *mean* sensitivity (MAE / RMSE / Bias) | Independent `GTI_instant` cross-check (MAE / RMSE / Bias) | `hay_davies` vs. `GTI_instant` (MAE / RMSE / Bias) |
|---|---|---|---|---|---|---|
| `gfs_seamless` | `121.57 / 155.03 / -98.64` | **`69.26 / 104.54 / -1.95`** | `71.08 / 105.86 / +14.76` | `105.64 / 136.43 / +12.22` | `68.48 / 104.43 / -0.35` | `18.09 / 21.40 / +15.11` |
| `icon_seamless` | `125.77 / 159.33 / -100.83` | **`77.82 / 108.24 / +10.66`** | `79.68 / 110.48 / +26.30` | `111.64 / 140.23 / +20.09` | `77.04 / 108.08 / +11.66` | `16.38 / 18.66 / +14.63` |
| `ecmwf_ifs025` | `130.04 / 160.33 / -102.32` | `76.63 / 98.38 / -9.98` | **`74.05 / 97.38 / +12.73`** | `109.26 / 129.93 / +9.97` | `77.22 / 98.82 / -10.25` | `22.99 / 26.22 / +22.98` |

*Units: `W/m²`.*

**Key scientific findings from Evaluation A:**
1. **Autumn geometry bias eliminated:** Transposition cuts `raw GHI` bias by **`85–98%`** (e.g., Oct `ecmwf`: `-122.65 → +4.00 W/m²` HD / `-21.12` iso; `gfs`: `-123.47 → +0.21` HD / `-18.48` iso; `icon`: `-118.69 → +23.48` HD / `+5.26` iso) and drops RMSE by **`49–63 W/m²`**.
2. **Decision 1 validated quantitatively:** Instantaneous DNI/DHI beat Phase 6A hour-ending mean DNI/DHI by **`29.8–32.6 W/m²` RMSE** across all 3 centers (`105.86 vs 136.43`, `110.48 vs 140.23`, `97.38 vs 129.93`).
3. **Independent `GTI_instant` cross-check discovery:** Open-Meteo's `global_tilted_irradiance_instant` closely mirrors `solarPhysics.js`'s **`isotropic`** diffuse model (often within `0.1–2.0 W/m²` monthly mean on `ecmwf`/`gfs`), whereas `hay_davies` circumsolar brightening adds `+14.6` to `+23.0 W/m²` positive bias relative to `GTI_instant`. On `ecmwf` `30–45°` elevation (`n = 207`), `hay_davies` achieved `-1.21 W/m²` bias vs `-32.16` isotropic / `-166.91` raw GHI; on `gfs`/`icon`, `isotropic` had lower overall MAE and bias magnitude.

### Test-Window Elevation-Bin Bias (`W/m²`, `n = 526`)
| Elevation Bin (`n`) | Model | Raw GHI Bias | Isotropic Bias | Hay-Davies Bias | Raw RMSE | HD RMSE |
|---|---|---:|---:|---:|---:|---:|
| `0–15°` (`127`) | GFS / ICON / ECMWF | `-6.31 / -3.65 / -7.57` | `+4.68 / +18.98 / +9.31` | `+9.13 / +24.73 / +15.52` | `50.35 / 53.78 / 64.05` | `50.35 / 64.53 / 69.28` |
| `15–30°` (`133`) | GFS / ICON / ECMWF | `-76.86 / -68.53 / -66.35` | `+4.62 / +30.61 / +10.45` | `+20.63 / +46.19 / +32.71` | `140.56 / 136.51 / 138.10` | `107.56 / 119.37 / 111.50` |
| `30–45°` (`207`) | GFS / ICON / ECMWF | `-155.16 / -164.34 / -166.91` | `-11.26 / -5.86 / -32.16` | `+12.28 / +15.32 / -1.21` | `197.20 / 202.41 / 204.37` | `125.39 / 120.94 / 106.09` |
| `45°+` (`59`) | GFS / ICON / ECMWF | `-148.17 / -160.00 / -160.79` | `+1.62 / +5.77 / -19.79` | `+22.35 / +23.31 / +10.56` | `166.84 / 185.34 / 175.55` | `114.96 / 128.11 / 81.81` |

---

## 4. Evaluation B — PV AC Forecasting (Contiguous `1,154` Hours)

Thresholds: `>500 kW` export-cap events (`140` actual hours) and `>600 kW` near-inverter events (`21` actual hours). Common baselines:
- **`seasonal_naive_24h`**: `RMSE = 85.37 kW`, `MAE = 30.63 kW`, `nMAE = 3.43%`, `R² = 0.8384`, `bias = +1.73 kW`, `>500 kW` `P/R/F1 = 0.769 / 0.786 / 0.777` (`clipBias = -44.69 kW`).
- **`history_only_ridge_24h`**: `RMSE = 73.88 kW`, `MAE = 31.99 kW`, `nMAE = 3.58%`, `R² = 0.8790`, `skill = +0.1346`, `bias = +5.56 kW`, `>500 kW` `P/R/F1 = 0.758 / 0.671 / 0.712` (`clipBias = -59.44 kW`).

### Primary Scenario B (`704.80 kW` Train-Calibrated Ceiling)

| NWP Model (train derate) | Strategy | RMSE (kW) | MAE (kW) | nMAE% | R² | Skill vs Naive | Bias (kW) | `>500 kW` P / R / F1 | `>500 kW` Bias (kW) |
|---|---|---:|---:|---:|---:|---:|---:|---|---:|
| **`gfs_seamless`** (`0.8475`) | `raw_ghi_nwp_ridge_24h` | `65.76` | `28.70` | `3.21%` | `0.9042` | `+0.2297` | `-9.38` | `0.865 / 0.457 / 0.598` | `-81.05` |
| `gfs_seamless` | `physics_poa_hay_davies` | `74.31` | `35.40` | `3.96%` | `0.8776` | `+0.1296` | `+5.71` | `0.713 / 0.764 / 0.738` | **`-27.12`** |
| `gfs_seamless` | `physics_poa_isotropic` *(abl.)* | `73.97` | `35.28` | `3.95%` | `0.8787` | `+0.1336` | `+2.23` | `0.746 / 0.736 / 0.741` | `-37.49` |
| `gfs_seamless` | `physics_poa_noct` *(abl.)* | `73.67` | `35.30` | `3.95%` | `0.8797` | `+0.1371` | `+7.17` | `0.710 / 0.786 / 0.746` | `-25.21` |
| `gfs_seamless` | **`physics_poa_ridge_bias_corr`** | **`65.17`** | **`26.89`** | **`3.01%`** | **`0.9059`** | **`+0.2366`** | **`+1.28`** | `0.778 / 0.750 /` **`0.764`** | `-35.84` |
| `gfs_seamless` | `physics_poa_trailing_pr` | `75.66` | `35.40` | `3.96%` | `0.8731` | `+0.1138` | `-5.51` | `0.811 / 0.614 / 0.699` | `-66.03` |
| **`icon_seamless`** (`0.8765`) | `raw_ghi_nwp_ridge_24h` | **`63.38`** | **`26.90`** | **`3.01%`** | **`0.9110`** | **`+0.2576`** | `-8.90` | `0.938 / 0.536 / 0.682` | `-73.81` |
| `icon_seamless` | `physics_poa_hay_davies` | `79.94` | `39.44` | `4.42%` | `0.8584` | `+0.0637` | `+14.16` | `0.682 / 0.829 / 0.748` | **`-9.58`** |
| `icon_seamless` | `physics_poa_isotropic` *(abl.)* | `78.75` | `38.90` | `4.36%` | `0.8625` | `+0.0776` | `+10.63` | `0.725 / 0.829 / 0.773` | `-19.09` |
| `icon_seamless` | `physics_poa_noct` *(abl.)* | `78.92` | `39.31` | `4.40%` | `0.8620` | `+0.0756` | `+14.99` | `0.692 / 0.836 / 0.757` | `-9.30` |
| `icon_seamless` | `physics_poa_ridge_bias_corr` | `65.53` | `28.42` | `3.18%` | `0.9048` | `+0.2324` | `+8.50` | `0.776 / 0.793 /` **`0.785`** | `-19.33` |
| `icon_seamless` | `physics_poa_trailing_pr` | `78.06` | `38.77` | `4.34%` | `0.8649` | `+0.0857` | `-4.55` | `0.850 / 0.564 / 0.678` | `-71.50` |
| **`ecmwf_ifs025`** (`0.8864`) | `raw_ghi_nwp_ridge_24h` | **`62.56`** | **`26.46`** | **`2.96%`** | **`0.9133`** | **`+0.2673`** | `-8.31` | `0.957 / 0.471 / 0.632` | `-77.17` |
| `ecmwf_ifs025` | `physics_poa_hay_davies` | `75.61` | `37.70` | `4.22%` | `0.8733` | `+0.1144` | `+10.28` | `0.721 / 0.793 / 0.755` | **`-28.07`** |
| `ecmwf_ifs025` | `physics_poa_isotropic` *(abl.)* | `74.17` | `37.15` | `4.16%` | `0.8781` | `+0.1312` | `+5.19` | `0.757 / 0.736 / 0.746` | `-42.99` |
| `ecmwf_ifs025` | `physics_poa_noct` *(abl.)* | `75.09` | `37.65` | `4.22%` | `0.8750` | `+0.1204` | `+11.22` | `0.712 / 0.793 / 0.750` | `-26.79` |
| `ecmwf_ifs025` | `physics_poa_ridge_bias_corr` | `62.67` | `26.48` | `2.96%` | `0.9129` | `+0.2659` | `+4.22` | `0.794 / 0.800 /` **`0.797`** | `-31.95` |
| `ecmwf_ifs025` | `physics_poa_trailing_pr` | `75.68` | `38.32` | `4.29%` | `0.8731` | `+0.1136` | `-4.95` | `0.865 / 0.457 / 0.598` | `-79.07` |
| *Diagnostic* | `oracle_perfect_weather` *(NOT op.)* | `46.94` | `17.31` | `1.94%` | `0.9512` | `+0.4502` | `+10.21` | `0.838 / 0.957 / 0.893` | `+19.56` |

**Honest negative & mixed findings in Evaluation B:**
1. **Pure physics RMSE was WORSE than raw-GHI Ridge on all 3 NWP centers** (`74.31–79.94` vs `62.56–65.76 kW`) — lacking autoregressive lags and carrying positive September/October bias (`+11.4/+14.3/+12.1 kW` in Sep), pure physics makes larger mid-ramp errors even while fixing high-power clipping bias.
2. **Causal trailing 14-day PR (`physics_poa_trailing_pr`) HURT clipping recall and dispatch** (`PR mean = 0.885–0.929`, `0` warmup fallbacks): it learned a depressed ratio from September's low-yield dip and dragged October's recovered clipping hours downward (`clipBias -66.0 to -79.1 kW`, recall `45.7–61.4%`).
3. **AC ceiling sensitivity (A vs B vs C) changed `RMSE` minimally (`< 1.2 kW`)** across `662.4 / 704.8 / 705.0 kW`, with `662.4 kW` clipping `>600 kW` events more aggressively (`recall 0.048–0.191` vs `0.095–0.238` at `704.8 kW`). `physics_poa_ridge_bias_corr` was nearly invariant across ceilings.
4. **Faiman vs. NOCT (`physics_poa_noct`) differed by `< 1.1 kW RMSE`**, confirming wind-cooled cell temperature is a second-order term compared to POA transposition and clipping representation (especially without measured module temperature).

---

## 5. Track A MILP Dispatch Validation (Exact Phase 6C-r1 Conditions)

- **Parity verified vs. `phase6c_nwp_dispatch_results.json`:** `seasonal_naive_24h` = `$12,934.03` (**`$0.00` diff**); `oracle_perfect_foresight_milp` = `$13,086.29` (**`$0.00` diff**).
- **Hard runtime causality assertions:** **`383,880` horizon entries checked, `0` causal violations, `0` out-of-horizon entries, `0` duplicates, `0` NWP fallbacks.** All 15 strategies returned **`endSocPct = 50%`, `constraintViolations = 0`, `valid = true`**.
- No-storage baseline: `$8,910.56` (`8,916.80 kWh` curtailed).

| Strategy | Net Value (USD) | Δ vs Naive (USD) | Value Captured vs Naive | Curtailment Avoided (kWh) | Valid |
|---|---:|---:|---:|---:|---|
| `seasonal_naive_24h` | `$12,934.03` | `$0.00` | `0.00%` | `7,138.81` | `true` |
| `history_only_ridge_24h` | `$12,861.57` | `-$72.46` | `-47.59%` | `6,225.32` | `true` |
| `raw_ghi_ridge_gfs_seamless` | `$12,813.78` | `-$120.25` | `-78.98%` | `5,706.13` | `true` |
| **`physics_poa_hd_gfs_seamless`** | **`$12,948.59`** | **`+$14.56`** | **`+9.56%`** | `6,825.27` | `true` |
| `physics_poa_ridge_gfs_seamless` | `$12,901.80` | `-$32.23` | `-21.17%` | `6,620.02` | `true` |
| `physics_poa_trailing_pr_gfs_seamless` | `$12,905.09` | `-$28.94` | `-19.01%` | `6,267.90` | `true` |
| `raw_ghi_ridge_icon_seamless` | `$12,823.57` | `-$110.46` | `-72.55%` | `5,844.37` | `true` |
| **`physics_poa_hd_icon_seamless`** | **`$12,967.82`** | **`+$33.79`** | **`+22.19%`** | `6,990.73` | `true` |
| **`physics_poa_ridge_icon_seamless`** | **`$12,968.18`** | **`+$34.15`** | **`+22.43%`** | **`7,127.12`** | `true` |
| `physics_poa_trailing_pr_icon_seamless` | `$12,924.86` | `-$9.17` | `-6.02%` | `6,261.26` | `true` |
| `raw_ghi_ridge_ecmwf_ifs025` | `$12,812.95` | `-$121.08` | `-79.52%` | `5,720.97` | `true` |
| **`physics_poa_hd_ecmwf_ifs025`** | **`$12,956.71`** | **`+$22.68`** | **`+14.90%`** | `6,699.78` | `true` |
| **`physics_poa_ridge_ecmwf_ifs025`** | **`$12,939.27`** | **`+$5.24`** | **`+3.44%`** | `6,788.54` | `true` |
| `physics_poa_trailing_pr_ecmwf_ifs025` | `$12,925.96` | `-$8.07` | `-5.30%` | `6,237.15` | `true` |
| *`oracle_perfect_foresight_milp` (NOT op.)* | *`$13,086.29`* | *`+$152.26`* | *`100.00%`* | *`8,916.80`* | *`true`* |

**Core engineering takeaway:** **Overall RMSE did NOT predict battery dispatch value — `>500 kW` clipping-hour accuracy did.** Pure `physics_poa_hd` had higher RMSE (`74.3–79.9 kW`) than `raw_ghi_ridge` (`62.6–65.8 kW`), yet earned **`+$134.81` to `+$144.25` MORE real-data MILP value** and flipped all three NWP centers from `-72.6%..-79.5%` to **`+9.56%..+22.19%`** value captured above `seasonal_naive_24h`.

---

## 6. Stage 1 Acceptance Criteria Verdict

1. **Irradiance transposition (≥ 50% autumn bias reduction, Oct `|bias| < 70 W/m²`):** **PASS** across all 3 NWP models (`85–98%` reduction; Oct HD bias `+0.21`, `+23.48`, `+4.00 W/m²`).
2. **Forecast & clipping check (lower RMSE OR `|clipBias| < 30 kW` and recall `≥ 70%`):** **PASS on clipping criteria** (`physics_poa_hd`: recall `76.4–82.9%`, `|clipBias| = 9.58–28.07 kW`; **MIXED on RMSE** — pure physics lost to raw-GHI Ridge; `physics_poa_ridge_bias_corr` tied/beat GFS RMSE while keeping recall `75.0–80.0%`).
3. **Dispatch-value check (beat raw-GHI Ridge AND match/beat `seasonal_naive_24h`):** **PASS for `physics_poa_hd` across ALL 3 NWP centers** (`$12,948.59–$12,967.82` vs `$12,934.03` naive / `$12,812.95–$12,823.57` raw-GHI). **MIXED for `physics_poa_ridge`** (beat naive on ICON & ECMWF, lagged on GFS). **FAIL for `physics_poa_trailing_pr`** (lagged naive on all 3 centers).

---

**Stopping after Stage 2B for review. Stage 2C and live Track B optimizer integration have NOT been started.**
