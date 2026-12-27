/**
 * Pure, zero-dependency solar geometry, irradiance transposition, cell temperature,
 * and PV AC power conversion models for GridLens Phase 6D.
 *
 * Conventions:
 *  - Solar & surface azimuth: 0° = North, 90° = East, 180° = South, 270° = West (clockwise).
 *  - Tilt angle: 0° = horizontal, 90° = vertical.
 *  - Irradiance: W/m² (non-negative).
 *  - No site-specific parameters are hardcoded in this module.
 */

import { clamp, computeCellTemperature, round } from './physics.js';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const SOLAR_CONSTANT_WM2 = 1367.0;
const LOW_SUN_ELEVATION_DEG = 5.0; // Below 5° elevation (zenith > 85°), diffuse-only anisotropy guard
const MAX_RB = 5.0;                // Cap circumsolar beam transposition factor against division instability

/**
 * Deterministic astronomical solar position using standard NOAA equations.
 * Azimuth convention: 0° = North, 90° = East, 180° = South, 270° = West.
 */
export function computeSolarPosition(tsMs, latDeg, lonDeg) {
  if (!Number.isFinite(tsMs) || !Number.isFinite(latDeg) || !Number.isFinite(lonDeg)) {
    throw new TypeError('tsMs, latDeg, and lonDeg must be finite numbers');
  }
  if (latDeg < -90 || latDeg > 90 || lonDeg < -180 || lonDeg > 180) {
    throw new RangeError(`Invalid coordinates: lat=${latDeg}, lon=${lonDeg}`);
  }

  const d = new Date(tsMs);
  const startOfYear = Date.UTC(d.getUTCFullYear(), 0, 1);
  const doy = Math.floor((tsMs - startOfYear) / 86_400_000) + 1;
  const utcHours = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
  const gamma = ((2 * Math.PI) / 365) * (doy - 1 + (utcHours - 12) / 24);

  const eqTimeMin =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));

  const declRad =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma);

  const trueSolarMin = (((utcHours * 60 + eqTimeMin + 4 * lonDeg) % 1440) + 1440) % 1440;
  const hourAngleDeg = trueSolarMin / 4 - 180; // negative = morning (East), positive = afternoon (West)
  const haRad = hourAngleDeg * DEG_TO_RAD;
  const latRad = latDeg * DEG_TO_RAD;

  const sinEl = clamp(
    Math.sin(latRad) * Math.sin(declRad) + Math.cos(latRad) * Math.cos(declRad) * Math.cos(haRad),
    -1,
    1
  );
  const elRad = Math.asin(sinEl);
  const elevationDeg = elRad * RAD_TO_DEG;
  const zenithDeg = 90 - elevationDeg;

  const denom = Math.cos(latRad) * Math.cos(elRad);
  let azimuthDeg = 180;
  if (Math.abs(denom) > 1e-8) {
    const cosAz = clamp((Math.sin(declRad) - Math.sin(latRad) * sinEl) / denom, -1, 1);
    const azBase = Math.acos(cosAz) * RAD_TO_DEG;
    azimuthDeg = hourAngleDeg < 0 ? azBase : (360 - azBase) % 360;
  } else {
    azimuthDeg = latDeg >= 0 ? 180 : 0;
  }

  return {
    elevationDeg: round(elevationDeg, 4),
    zenithDeg: round(zenithDeg, 4),
    azimuthDeg: round(azimuthDeg, 4),
    dayOfYear: doy,
  };
}

/**
 * Cosine of the angle of incidence (cos θ_i) between the solar beam and a tilted surface normal.
 * Both solarPos.azimuthDeg and surfaceAzimuthDeg use 0°=N, 90°=E, 180°=S, 270°=W.
 */
export function computeAngleOfIncidenceCos(solarPos, tiltDeg, surfaceAzimuthDeg) {
  if (!solarPos || !Number.isFinite(solarPos.zenithDeg) || !Number.isFinite(solarPos.azimuthDeg)) {
    throw new TypeError('Valid solarPos with zenithDeg and azimuthDeg is required');
  }
  if (!Number.isFinite(tiltDeg) || tiltDeg < 0 || tiltDeg > 90) {
    throw new RangeError(`tiltDeg must be within [0, 90], got ${tiltDeg}`);
  }
  if (!Number.isFinite(surfaceAzimuthDeg)) {
    throw new TypeError('surfaceAzimuthDeg must be finite');
  }

  const zenRad = solarPos.zenithDeg * DEG_TO_RAD;
  const tiltRad = tiltDeg * DEG_TO_RAD;
  const dAzRad = (solarPos.azimuthDeg - surfaceAzimuthDeg) * DEG_TO_RAD;
  return clamp(
    Math.cos(zenRad) * Math.cos(tiltRad) + Math.sin(zenRad) * Math.sin(tiltRad) * Math.cos(dAzRad),
    -1,
    1
  );
}

/**
 * Extraterrestrial normal solar irradiance (W/m²) adjusted for Earth–Sun orbital eccentricity.
 */
export function computeExtraterrestrialDni(dayOfYear = 172) {
  const doy = clamp(Number(dayOfYear) || 172, 1, 366);
  return SOLAR_CONSTANT_WM2 * (1 + 0.033 * Math.cos((2 * Math.PI * doy) / 365));
}

/**
 * Transpose horizontal/normal irradiance components (GHI, DNI, DHI) onto a tilted plane-of-array.
 *
 * Supported models:
 *  - 'hay_davies' (Hay & Davies 1980 anisotropic sky: circumsolar + isotropic diffuse)
 *  - 'isotropic'  (Liu & Jordan 1961 isotropic diffuse sky)
 *
 * Low-sun numerical guard:
 *  - When elevationDeg <= 0: returns exact 0 W/m² (isNight: true).
 *  - When 0 < elevationDeg < 5°: computes beam strictly via `dni * max(0, cosAoi)` (zero division by cos θ_z)
 *    and falls back to isotropic diffuse (lowSunDiffuseOnly: true) to prevent horizon amplification artifacts.
 *  - For elevationDeg >= 5°: Hay-Davies `R_b = cos θ_i / cos θ_z` is capped at MAX_RB = 5.0.
 */
export function transposeToPoa({
  ghiWm2,
  dniWm2,
  dhiWm2,
  solarPos,
  tiltDeg = 0,
  surfaceAzimuthDeg = 180,
  albedo = 0.2,
  model = 'hay_davies',
  dayOfYear = null,
}) {
  if (!['hay_davies', 'isotropic'].includes(model)) {
    throw new RangeError(`Unsupported transposition model: ${model}`);
  }
  if (!Number.isFinite(tiltDeg) || tiltDeg < 0 || tiltDeg > 90) {
    throw new RangeError(`tiltDeg must be within [0, 90], got ${tiltDeg}`);
  }
  if (!Number.isFinite(albedo) || albedo < 0 || albedo > 1) {
    throw new RangeError(`albedo must be within [0, 1], got ${albedo}`);
  }
  if (!solarPos || !Number.isFinite(solarPos.elevationDeg) || !Number.isFinite(solarPos.zenithDeg)) {
    throw new TypeError('Valid solarPos is required');
  }

  const hasAnyValid = Number.isFinite(ghiWm2) || Number.isFinite(dniWm2) || Number.isFinite(dhiWm2);
  if (!hasAnyValid) {
    return {
      isValid: false,
      isNight: solarPos.elevationDeg <= 0,
      lowSunDiffuseOnly: false,
      model,
      cosAoi: 0,
      poaTotalWm2: null,
      poaBeamWm2: null,
      poaDiffuseWm2: null,
      poaGroundWm2: null,
    };
  }

  if (solarPos.elevationDeg <= 0) {
    return {
      isValid: true,
      isNight: true,
      lowSunDiffuseOnly: false,
      model,
      cosAoi: 0,
      poaTotalWm2: 0,
      poaBeamWm2: 0,
      poaDiffuseWm2: 0,
      poaGroundWm2: 0,
    };
  }

  const flags = [];
  const clean = (v, name) => {
    if (!Number.isFinite(v)) {
      flags.push(`missing_${name}`);
      return 0;
    }
    if (v < 0) {
      flags.push(`negative_${name}_clamped`);
      return 0;
    }
    return v;
  };

  const ghi = clean(ghiWm2, 'ghi');
  const dni = clean(dniWm2, 'dni');
  const dhi = clean(dhiWm2, 'dhi');

  const cosAoi = computeAngleOfIncidenceCos(solarPos, tiltDeg, surfaceAzimuthDeg);
  const cosAoiPos = Math.max(0, cosAoi);
  const tiltRad = tiltDeg * DEG_TO_RAD;
  const cosTilt = Math.cos(tiltRad);
  const skyViewFactor = (1 + cosTilt) / 2;
  const groundViewFactor = (1 - cosTilt) / 2;

  const poaBeam = dni * cosAoiPos;
  const poaGround = ghi * albedo * groundViewFactor;

  const lowSun = solarPos.elevationDeg < LOW_SUN_ELEVATION_DEG;
  let poaDiffuse;
  if (model === 'hay_davies' && !lowSun) {
    const doy = dayOfYear ?? solarPos.dayOfYear ?? 172;
    const i0 = computeExtraterrestrialDni(doy);
    const ai = clamp(dni / i0, 0, 1);
    const cosZen = Math.max(Math.cos((90 - LOW_SUN_ELEVATION_DEG) * DEG_TO_RAD), Math.cos(solarPos.zenithDeg * DEG_TO_RAD));
    const rb = clamp(cosAoiPos / cosZen, 0, MAX_RB);
    poaDiffuse = dhi * (ai * rb + (1 - ai) * skyViewFactor);
  } else {
    poaDiffuse = dhi * skyViewFactor;
  }

  const poaTotal = poaBeam + poaDiffuse + poaGround;

  return {
    isValid: true,
    isNight: false,
    lowSunDiffuseOnly: model === 'hay_davies' && lowSun,
    model,
    cosAoi: round(cosAoi, 5),
    poaTotalWm2: round(poaTotal, 3),
    poaBeamWm2: round(poaBeam, 3),
    poaDiffuseWm2: round(poaDiffuse, 3),
    poaGroundWm2: round(poaGround, 3),
    ...(flags.length ? { flags } : {}),
  };
}

/**
 * Faiman (2008) wind-cooled PV cell/module temperature estimate (°C).
 * Adjusts wind speed from meteorological height (default 10 m) to module height (default 2 m)
 * via open-terrain power law: v_mod = v_ref * (h_mod / h_ref)^windShearExp.
 * Returned value is explicitly flagged as estimated (isMeasured: false).
 */
export function computeFaimanCellTempC({
  ambientTempC,
  poaWm2,
  windSpeedMs = 1.0,
  windHeightM = 10,
  moduleHeightM = 2,
  windShearExp = 0.2,
  u0 = 25.0,
  u1 = 6.84,
}) {
  const tAmb = Number.isFinite(ambientTempC) ? ambientTempC : 25;
  const gPoa = Number.isFinite(poaWm2) ? Math.max(0, poaWm2) : 0;
  const vRef = Number.isFinite(windSpeedMs) ? Math.max(0, windSpeedMs) : 1.0;
  const hRef = Math.max(0.5, Number(windHeightM) || 10);
  const hMod = Math.max(0.5, Number(moduleHeightM) || 2);
  const modWindMs = vRef * ((hMod / hRef) ** Math.max(0, Number(windShearExp) || 0));
  const denom = Math.max(1.0, u0 + u1 * modWindMs);
  const cellTempC = tAmb + gPoa / denom;

  return {
    cellTempC: round(cellTempC, 2),
    moduleWindSpeedMs: round(modWindMs, 3),
    model: 'faiman_2008_estimated',
    isMeasured: false,
  };
}

/**
 * Convert plane-of-array irradiance and weather conditions into PV AC power (kW).
 * Strictly separates:
 *  - DC nameplate capacity (`dcCapacityKw`)
 *  - Effective AC inverter ceiling (`acCeilingKw`, defaults to `dcCapacityKw` if omitted)
 *  - Grid export interconnection cap (`maxGridExportKw`, optional; NEVER conflated with inverter clipping)
 *  - Temperature derating and system loss factors
 */
export function convertNwpToPvAcKw({
  poaWm2,
  ambientTempC = 25,
  windSpeedMs = 1.0,
  dcCapacityKw,
  acCeilingKw = null,
  maxGridExportKw = null,
  tempCoeffPerC = -0.004,
  inverterEfficiency = 0.96,
  soilingFactor = 0.97,
  mismatchFactor = 0.98,
  systemDerate = 1.0,
  tempModel = 'faiman', // 'faiman' | 'noct'
  noctC = 45,
  windHeightM = 10,
  moduleHeightM = 2,
}) {
  if (!Number.isFinite(dcCapacityKw) || dcCapacityKw <= 0) {
    throw new RangeError(`dcCapacityKw must be positive, got ${dcCapacityKw}`);
  }
  const effAcCeiling = acCeilingKw === null || acCeilingKw === undefined
    ? dcCapacityKw
    : Math.max(0, Number(acCeilingKw));
  const tAmb = Number.isFinite(ambientTempC) ? ambientTempC : 25;

  if (!Number.isFinite(poaWm2) || poaWm2 <= 0) {
    return {
      acPowerKw: 0,
      rawDcKw: 0,
      acPreClipKw: 0,
      inverterClippedKw: 0,
      exportLimitedKw: 0,
      gridCurtailedKw: 0,
      cellTempC: round(tAmb, 2),
      cellTempModel: tempModel === 'noct' ? 'noct_estimated' : 'faiman_2008_estimated',
      cellTempIsMeasured: false,
      tempFactor: 1.0,
    };
  }

  const gPoa = Math.max(0, poaWm2);
  let cellTempC;
  let cellTempModel;
  if (tempModel === 'noct') {
    cellTempC = computeCellTemperature(tAmb, gPoa, noctC);
    cellTempModel = 'noct_estimated';
  } else {
    cellTempC = computeFaimanCellTempC({
      ambientTempC: tAmb,
      poaWm2: gPoa,
      windSpeedMs,
      windHeightM,
      moduleHeightM,
    }).cellTempC;
    cellTempModel = 'faiman_2008_estimated';
  }

  const tempFactor = clamp(1 + tempCoeffPerC * (cellTempC - 25), 0.65, 1.12);
  const rawDcKw = clamp(
    dcCapacityKw * (gPoa / 1000) * tempFactor * soilingFactor * mismatchFactor * systemDerate,
    0,
    dcCapacityKw * 1.25
  );
  const acPreClipKw = rawDcKw * inverterEfficiency;
  const acPowerKw = Math.min(acPreClipKw, effAcCeiling);
  const inverterClippedKw = Math.max(0, acPreClipKw - acPowerKw);

  let exportLimitedKw = acPowerKw;
  let gridCurtailedKw = 0;
  if (maxGridExportKw !== null && maxGridExportKw !== undefined && Number.isFinite(Number(maxGridExportKw))) {
    const expCap = Math.max(0, Number(maxGridExportKw));
    exportLimitedKw = Math.min(acPowerKw, expCap);
    gridCurtailedKw = Math.max(0, acPowerKw - exportLimitedKw);
  }

  return {
    acPowerKw: round(acPowerKw, 3),
    rawDcKw: round(rawDcKw, 3),
    acPreClipKw: round(acPreClipKw, 3),
    inverterClippedKw: round(inverterClippedKw, 3),
    exportLimitedKw: round(exportLimitedKw, 3),
    gridCurtailedKw: round(gridCurtailedKw, 3),
    cellTempC: round(cellTempC, 2),
    cellTempModel,
    cellTempIsMeasured: false,
    tempFactor: round(tempFactor, 4),
  };
}
