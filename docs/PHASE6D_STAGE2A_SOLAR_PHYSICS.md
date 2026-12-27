# GridLens Phase 6D Stage 2A — Solar Physics Foundation

- **Project identity preserved:** *Integration of AI and IoT for Smart Renewable Energy Management*
- **Baseline commit:** `bdd4a00` (`checkpoint-phase6c-r2`)
- **Scope:** Stage 2A **only** — pure zero-dependency solar physics module, timestamp-convention probe, unit tests, and Stage 2A documentation. Stage 2B (controlled benchmark) and Stage 2C (MILP dispatch validation) have **not** been started, and the live Track B optimizer was **not** modified.

---

## 1. Open-Meteo Instantaneous DNI/DHI & GTI Cross-Check Findings

Probed Open-Meteo Previous Runs API (`gfs_seamless`, `tilt=25`, `azimuth=0` [South in Open-Meteo convention]) on clear-sky summer (`2024-06-15`) and autumn (`2024-10-15`) days against observed `PVDAQ 2107` POA irradiance (without modifying Phase 6A raw files):

- **All 8 variables returned `24/24` non-null** on both dates (`W/m²`):
  - `shortwave_radiation_previous_day1`, `shortwave_radiation_instant_previous_day1`
  - `direct_normal_irradiance_previous_day1`, `direct_normal_irradiance_instant_previous_day1`
  - `diffuse_radiation_previous_day1`, `diffuse_radiation_instant_previous_day1`
  - `global_tilted_irradiance_previous_day1`, `global_tilted_irradiance_instant_previous_day1`
- **Timestamp alignment confirmed:** `*_previous_day1` (non-instant) are **preceding-hour means** (hour-ending), whereas `*_instant_previous_day1` are **instantaneous values at the timestamp**:
  - `2024-10-15T15:00Z` (just after sunrise): `DNI = 89.9` vs. `DNI_instant = 339.4 W/m²`.
  - `2024-10-15T20:00Z` (solar noon): observed `POA = 915.33 W/m²` vs. horizontal `GHI_instant = 674.6` (**`-240.7 W/m²`**) vs. tilted **`GTI_instant = 895.4 W/m²` (`-19.9 W/m²`)**.
  - `2024-06-15T15:00Z` (NE morning sun behind south array): observed `POA = 288.33 W/m²` vs. horizontal `GHI_instant = 395.6` (`+107.3 W/m²`) vs. tilted **`GTI_instant = 305.6 W/m²` (`+17.3 W/m²`)**.

---

## 2. Implemented Module (`backend/src/services/solarPhysics.js`)

Pure, zero-dependency ESM module with **no hardcoded site parameters**. Azimuth convention throughout: **`0° = North, 90° = East, 180° = South, 270° = West`** (clockwise).

1. **`computeSolarPosition(tsMs, latDeg, lonDeg)`** — Standard NOAA equations returning `{ elevationDeg, zenithDeg, azimuthDeg, dayOfYear }`. Throws on non-finite inputs or coordinates outside `[-90, 90] × [-180, 180]`.
2. **`computeAngleOfIncidenceCos(solarPos, tiltDeg, surfaceAzimuthDeg)`** — Exact spherical law of cosines clamped to `[-1, 1]`. Validates `tiltDeg ∈ [0, 90]`.
3. **`transposeToPoa({ ghiWm2, dniWm2, dhiWm2, solarPos, tiltDeg, surfaceAzimuthDeg, albedo, model, dayOfYear })`**:
   - Supports **`hay_davies`** (Hay & Davies 1980 anisotropic sky with orbital-eccentricity-adjusted `I_0`) and **`isotropic`** (Liu & Jordan 1961).
   - Returns `{ isValid, isNight, lowSunDiffuseOnly, model, cosAoi, poaTotalWm2, poaBeamWm2, poaDiffuseWm2, poaGroundWm2 }`.
   - **Safe low-sun handling:** Nighttime (`elevationDeg <= 0`) returns exact `0 W/m²`. For `0 < elevationDeg < 5°` (`zenith > 85°`), beam uses `dni · max(0, cos θ_i)` (no division by `cos θ_z`) and anisotropy falls back to isotropic diffuse (`lowSunDiffuseOnly: true`). For `elevationDeg >= 5°`, Hay-Davies `R_b = cos θ_i / cos θ_z` is capped at `MAX_RB = 5.0`.
   - Missing all three irradiance components returns `{ isValid: false, poaTotalWm2: null }` (never fakes `0`). Negative values are clamped safely with explicit flags.
4. **`computeFaimanCellTempC({ ambientTempC, poaWm2, windSpeedMs, windHeightM = 10, moduleHeightM = 2, windShearExp = 0.2, u0 = 25.0, u1 = 6.84 })`**:
   - Adjusts meteorological 10 m wind speed down to module height (`2 m`) via open-terrain power law `v_mod = v_ref · (h_mod / h_ref)^0.20` (`~0.725×` at 2 m).
   - Returns `{ cellTempC, moduleWindSpeedMs, model: 'faiman_2008_estimated', isMeasured: false }`.
5. **`convertNwpToPvAcKw(...)`**:
   - Supports both `'faiman'` and existing `'noct'` (`physics.js` `computeCellTemperature`).
   - Strictly separates `rawDcKw`, `acPreClipKw`, `acPowerKw`, **`inverterClippedKw`** (AC inverter ceiling), **`exportLimitedKw`**, and **`gridCurtailedKw`** (grid export cap). Never conflates inverter clipping with export curtailment.

---

## 3. Unit Tests & Limitations

- **[solar_physics.test.js](file:///C:/Users/POCHARAM%20AKSHAYA/OneDrive/Desktop/gridlens/tests/solar_physics.test.js)** (5 comprehensive tests covering independent NOAA solstice/equinox references in Northern & Southern hemispheres, azimuth continuity, AOI normal/behind/horizontal geometry, Hay-Davies vs. isotropic, horizontal/vertical identities, nighttime/missing/negative/low-sun safety, Faiman wind/irradiance response vs. NOCT, and DC/AC/export-cap separation).
- **Limitations:**
  - NOAA equations have `~0.1–0.5°` accuracy (sufficient for hourly PV forecasting; not a high-precision astronomical ephemeris).
  - Power-law wind adjustment (`α = 0.20`) and default Faiman coefficients (`u0 = 25.0`, `u1 = 6.84`) are literature defaults — not site-calibrated against measured module temperature (PVDAQ `2107` has `0` module-temp sensors).
  - Albedo (`ρ = 0.2`) is assumed constant across seasons.
  - Existing Phase 6A raw files contain preceding-hour mean `dni_wm2` / `dhi_wm2`; Stage 2B should explicitly decide whether to fetch `*_instant_previous_day1` DNI/DHI (separately, without modifying Phase 6A raw files) for exact timestamp-matched transposition.

---

**Stopping after Stage 2A awaiting review and approval before starting Stage 2B.**
