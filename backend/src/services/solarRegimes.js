/**
 * Pure, zero-dependency Solar Operating Regime Intelligence module (Phase 6D Stage 2D).
 *
 * CRITICAL LEAKAGE-SAFETY DESIGN:
 *  - Explicitly separates:
 *      1. `classifyRetrospectiveRegime()` — uses OBSERVED target-hour outcomes for
 *         post-hoc evaluation, diagnostics, and error attribution ONLY.
 *      2. `classifyCausalForecastRegime()` — uses ONLY forecast-time inputs genuinely
 *         available at `originMs` (solar geometry, NWP forecast irradiance/cloud,
 *         predicted power, prior-hour forecast ramp). Safe for operational modeling.
 *  - Zero site-specific constants hardcoded; caller passes `ratedDcKw`, `exportCapKw`,
 *    `acCeilingKw`, and optional `thresholds`.
 */

import { clamp, round } from './physics.js';
import { computeExtraterrestrialDni } from './solarPhysics.js';

export const DEFAULT_REGIME_THRESHOLDS = Object.freeze({
  nightElevationDeg: 0.0,           // Sun below geometric horizon
  lowElevationDeg: 15.0,            // Low-sun airmass / horizon shading band
  lowGenFractionOfDc: 0.15,         // <15% DC nameplate (~134 kW on 893 kW array)
  highGenFractionOfDc: 0.50,        // >=50% DC nameplate (~446.5 kW on 893 kW array)
  rapidRampPoaWm2PerHr: 180.0,      // >=180 W/m²/h step (~20% STC irradiance in 1 hour)
  clearSkyKtMin: 0.65,              // Standard Liu-Jordan / Perez clearness index threshold
  cloudyKtMax: 0.45,                // Standard overcast / heavy cloud clearness index threshold
  clearSkyCloudPctMax: 20.0,        // NWP total cloud cover <=20% when k_t unavailable
  cloudyCloudPctMin: 60.0,          // NWP total cloud cover >=60% when k_t unavailable
  exportBoundaryBandKw: 75.0,       // ±75 kW band around interconnection export cap
  touPeakStartLocalHour: 14,        // Pre-peak charging transition window (local hour)
  touPeakEndLocalHour: 17,          // Evening peak onset transition window (local hour)
});

/**
 * Deterministic horizontal extraterrestrial irradiance (W/m²) from solar elevation & DOY.
 * Pure geometry — zero weather observations required.
 */
export function computeExtraterrestrialHorizontalWm2(elevationDeg, dayOfYear = 172) {
  if (!Number.isFinite(elevationDeg) || elevationDeg <= 0) return 0;
  const i0 = computeExtraterrestrialDni(dayOfYear);
  return round(i0 * Math.sin(elevationDeg * (Math.PI / 180)), 3);
}

/**
 * Clearness index k_t = GHI / GHI_ext_horiz (clamped to [0, 1.25]).
 * Returns null if extraterrestrial horizontal irradiance is too small (<30 W/m²)
 * so dawn/dusk division instability cannot corrupt sky-condition labels.
 */
export function computeClearnessIndex(ghiWm2, elevationDeg, dayOfYear = 172) {
  if (!Number.isFinite(ghiWm2) || !Number.isFinite(elevationDeg) || elevationDeg <= 5) return null;
  const ghiExt = computeExtraterrestrialHorizontalWm2(elevationDeg, dayOfYear);
  if (!Number.isFinite(ghiExt) || ghiExt < 30) return null;
  return round(clamp(Math.max(0, ghiWm2) / ghiExt, 0, 1.25), 4);
}

function resolveSkyCondition({ kt, cloudCoverPct, t }) {
  if (kt !== null) {
    if (kt >= t.clearSkyKtMin) return 'clear_sky';
    if (kt < t.cloudyKtMax) return 'cloudy';
    return 'partly_cloudy';
  }
  if (Number.isFinite(cloudCoverPct)) {
    if (cloudCoverPct <= t.clearSkyCloudPctMax) return 'clear_sky';
    if (cloudCoverPct >= t.cloudyCloudPctMin) return 'cloudy';
    return 'partly_cloudy';
  }
  return 'unknown_sky';
}

/**
 * Flag hours where modest forecast errors are most likely to alter battery dispatch:
 *  - Within ±exportBoundaryBandKw of the grid export cap (binary curtailment threshold).
 *  - During the local pre-peak charging-to-peak-discharge transition window.
 */
export function isForecastErrorSensitiveHour({
  powerEstimateKw,
  exportCapKw,
  localHour = null,
  thresholds = DEFAULT_REGIME_THRESHOLDS,
}) {
  const t = { ...DEFAULT_REGIME_THRESHOLDS, ...thresholds };
  const reasons = [];
  if (Number.isFinite(powerEstimateKw) && Number.isFinite(exportCapKw)) {
    if (Math.abs(powerEstimateKw - exportCapKw) <= t.exportBoundaryBandKw) {
      reasons.push('near_export_cap_boundary');
    }
  }
  if (Number.isFinite(localHour) && localHour >= t.touPeakStartLocalHour && localHour < t.touPeakEndLocalHour) {
    reasons.push('pre_peak_tou_transition');
  }
  return {
    sensitive: reasons.length > 0,
    reasons,
  };
}

/**
 * RETROSPECTIVE operating regime classification using OBSERVED target-hour outcomes.
 * For post-hoc evaluation, error attribution, and dispatch diagnostics ONLY.
 * NEVER pass outputs of this function as features into an operational forecast!
 */
export function classifyRetrospectiveRegime({
  obsPowerKw,
  obsPoaWm2 = null,
  prevObsPoaWm2 = null,
  nwpGhiForClearnessWm2 = null,
  nwpCloudCoverPct = null,
  solarPos,
  ratedDcKw,
  exportCapKw,
  localHour = null,
  thresholds = DEFAULT_REGIME_THRESHOLDS,
}) {
  const t = { ...DEFAULT_REGIME_THRESHOLDS, ...thresholds };
  if (!solarPos || !Number.isFinite(solarPos.elevationDeg)) {
    throw new TypeError('Valid solarPos with elevationDeg is required');
  }
  const elev = solarPos.elevationDeg;
  const isNight = elev <= t.nightElevationDeg;
  const kt = isNight ? null : computeClearnessIndex(nwpGhiForClearnessWm2 ?? obsPoaWm2, elev, solarPos.dayOfYear);
  const sky = isNight ? 'night' : resolveSkyCondition({ kt, cloudCoverPct: nwpCloudCoverPct, t });
  const rampWm2 = Number.isFinite(obsPoaWm2) && Number.isFinite(prevObsPoaWm2)
    ? round(obsPoaWm2 - prevObsPoaWm2, 2)
    : null;
  const isRapidRamp = !isNight && rampWm2 !== null && Math.abs(rampWm2) >= t.rapidRampPoaWm2PerHr;
  const isExportLimited = Number.isFinite(obsPowerKw) && Number.isFinite(exportCapKw) && obsPowerKw >= exportCapKw;
  const isCurtailmentProne = Number.isFinite(obsPowerKw) && Number.isFinite(exportCapKw) && obsPowerKw >= exportCapKw * 0.90;
  const isHighGen = !isNight && Number.isFinite(obsPowerKw) && obsPowerKw >= ratedDcKw * t.highGenFractionOfDc;
  const isLowGen = !isNight && (elev < t.lowElevationDeg || (Number.isFinite(obsPowerKw) && obsPowerKw < ratedDcKw * t.lowGenFractionOfDc));
  const sens = isForecastErrorSensitiveHour({ powerEstimateKw: obsPowerKw, exportCapKw, localHour, thresholds: t });

  let primaryRegime;
  if (isNight) primaryRegime = 'night';
  else if (isExportLimited) primaryRegime = 'export_limited';
  else if (isRapidRamp) primaryRegime = 'rapid_ramp';
  else if (isHighGen) primaryRegime = 'high_generation';
  else if (isLowGen) primaryRegime = 'low_generation';
  else primaryRegime = sky; // clear_sky | cloudy | partly_cloudy

  return {
    labelSpace: 'retrospective_observed',
    primaryRegime,
    skyCondition: sky,
    clearnessIndexKt: kt,
    poaRampWm2PerHr: rampWm2,
    flags: {
      isNight,
      isLowGen,
      isHighGen,
      isRapidRamp,
      isExportLimited,
      isCurtailmentProne,
      isErrorSensitive: sens.sensitive,
    },
    errorSensitiveReasons: sens.reasons,
  };
}

/**
 * CAUSAL forecast-time regime classification using ONLY predictors genuinely
 * available at forecast issuance (`originMs`).
 * Safe for Mixture-of-Experts routing, regime-gated blending, and operational tagging.
 */
export function classifyCausalForecastRegime({
  forecastGhiWm2,
  forecastPoaWm2,
  prevForecastPoaWm2 = null,
  forecastCloudCoverPct = null,
  forecastBaseAcKw,
  solarPos,
  ratedDcKw,
  exportCapKw,
  localHour = null,
  thresholds = DEFAULT_REGIME_THRESHOLDS,
}) {
  const t = { ...DEFAULT_REGIME_THRESHOLDS, ...thresholds };
  if (!solarPos || !Number.isFinite(solarPos.elevationDeg)) {
    throw new TypeError('Valid solarPos with elevationDeg is required');
  }
  const elev = solarPos.elevationDeg;
  const isNight = elev <= t.nightElevationDeg;
  const kt = isNight ? null : computeClearnessIndex(forecastGhiWm2, elev, solarPos.dayOfYear);
  const sky = isNight ? 'night' : resolveSkyCondition({ kt, cloudCoverPct: forecastCloudCoverPct, t });
  const rampWm2 = Number.isFinite(forecastPoaWm2) && Number.isFinite(prevForecastPoaWm2)
    ? round(forecastPoaWm2 - prevForecastPoaWm2, 2)
    : null;
  const isRapidRamp = !isNight && rampWm2 !== null && Math.abs(rampWm2) >= t.rapidRampPoaWm2PerHr;
  const isExportProne = !isNight && Number.isFinite(forecastBaseAcKw) && Number.isFinite(exportCapKw) && forecastBaseAcKw >= exportCapKw * 0.90;
  const isHighGen = !isNight && Number.isFinite(forecastBaseAcKw) && forecastBaseAcKw >= ratedDcKw * t.highGenFractionOfDc;
  const isLowGen = !isNight && (elev < t.lowElevationDeg || (Number.isFinite(forecastBaseAcKw) && forecastBaseAcKw < ratedDcKw * t.lowGenFractionOfDc));
  const sens = isForecastErrorSensitiveHour({ powerEstimateKw: forecastBaseAcKw, exportCapKw, localHour, thresholds: t });

  // Coarser 4-way daylight routing bucket designed to keep training sample sizes robust
  let routingBucket;
  if (isNight) routingBucket = 'night';
  else if (isExportProne || isHighGen) routingBucket = 'high_output_or_export_prone';
  else if (isRapidRamp || sky === 'cloudy') routingBucket = 'cloudy_or_ramp';
  else if (isLowGen) routingBucket = 'low_generation';
  else routingBucket = 'clear_or_partly_cloudy';

  return {
    labelSpace: 'causal_forecast_time',
    routingBucket,
    skyCondition: sky,
    clearnessIndexKt: kt,
    forecastPoaRampWm2PerHr: rampWm2,
    flags: {
      isNight,
      isLowGen,
      isHighGen,
      isRapidRamp,
      isExportProne,
      isErrorSensitive: sens.sensitive,
    },
    errorSensitiveReasons: sens.reasons,
  };
}
