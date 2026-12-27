/**
 * Physics-based renewable energy generation, storage, and weather climatology models.
 * All formulas are documented in docs/METHODOLOGY.md and strictly unit-tested.
 */

export const DEFAULT_PHYSICS_PARAMS = Object.freeze({
  solar: {
    noctC: 45,                // Nominal Operating Cell Temperature (°C)
    tempCoeffPerC: -0.004,    // Typical crystalline silicon power temp coeff (%/°C)
    inverterEfficiency: 0.96, // DC-to-AC conversion efficiency
    soilingFactor: 0.97,      // Clean array nominal derate
    mismatchFactor: 0.98,     // Wiring & string mismatch factor
    referenceIrradiance: 1000 // STC irradiance (W/m²)
  },
  wind: {
    cutInMs: 3.0,
    ratedMs: 12.0,
    cutOutMs: 25.0,
    airDensityRefKgM3: 1.225,
    drivetrainEfficiency: 0.94
  },
  battery: {
    chargeEfficiency: 0.95,
    dischargeEfficiency: 0.95,
    minSocPct: 15,
    maxSocPct: 95,
    maxCRate: 0.5,
    nominalTempC: 27,
    selfDischargePerHour: 0.00015
  }
});

/** Deterministic Mulberry32 PRNG for reproducible historical telemetry and tests. */
export function createRng(seed = 20260416) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function round(val, digits = 3) {
  if (!Number.isFinite(val)) return 0;
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

/**
 * PV cell temperature using the standard NOCT approximation:
 * T_cell = T_amb + ((NOCT - 20) / 800) * G
 */
export function computeCellTemperature(ambientTempC, irradianceWm2, noctC = 45) {
  const g = Math.max(0, irradianceWm2);
  return ambientTempC + ((noctC - 20) / 800) * g;
}

/**
 * Solar PV AC output power (kW) with NOCT thermal derating and inverter efficiency.
 * Clamped to [0, ratedCapacityKw].
 */
export function computeSolarPowerKw({
  ratedCapacityKw,
  irradianceWm2,
  ambientTempC = 25,
  soilingFactor = DEFAULT_PHYSICS_PARAMS.solar.soilingFactor,
  inverterEfficiency = DEFAULT_PHYSICS_PARAMS.solar.inverterEfficiency,
  mismatchFactor = DEFAULT_PHYSICS_PARAMS.solar.mismatchFactor,
  noctC = DEFAULT_PHYSICS_PARAMS.solar.noctC,
  tempCoeffPerC = DEFAULT_PHYSICS_PARAMS.solar.tempCoeffPerC,
}) {
  const safeAmb = Number.isFinite(ambientTempC) ? ambientTempC : 25;
  if (!Number.isFinite(ratedCapacityKw) || ratedCapacityKw <= 0 || !Number.isFinite(irradianceWm2) || irradianceWm2 <= 0) {
    return { powerKw: 0, cellTempC: round(safeAmb, 2), efficiencyPct: 0 };
  }
  const g = Math.max(0, irradianceWm2);
  const cellTempC = computeCellTemperature(safeAmb, g, noctC);
  const tempFactor = clamp(1 + tempCoeffPerC * (cellTempC - 25), 0.65, 1.12);
  const rawDcKw = ratedCapacityKw * (g / 1000) * tempFactor * soilingFactor * mismatchFactor;
  const acKw = clamp(rawDcKw * inverterEfficiency, 0, ratedCapacityKw);
  const idealKw = ratedCapacityKw * (g / 1000);
  const effPct = idealKw > 0.01 ? clamp((acKw / idealKw) * 100, 0, 100) : 0;

  return {
    powerKw: round(acKw, 3),
    cellTempC: round(cellTempC, 2),
    efficiencyPct: round(effPct, 2),
  };
}

/**
 * Simplified air density (kg/m³) from ambient temperature (°C) at standard pressure.
 */
export function estimateAirDensity(ambientTempC = 25, pressureHpa = 1013.25) {
  const kelvin = Math.max(200, ambientTempC + 273.15);
  return (pressureHpa * 100) / (287.058 * kelvin);
}

/**
 * Wind turbine power curve (kW) with cubic ramp between cut-in and rated speed,
 * air-density scaling, and automatic storm cut-out above cutOutMs.
 */
export function computeWindPowerKw({
  ratedCapacityKw,
  windSpeedMs,
  ambientTempC = 25,
  cutInMs = DEFAULT_PHYSICS_PARAMS.wind.cutInMs,
  ratedMs = DEFAULT_PHYSICS_PARAMS.wind.ratedMs,
  cutOutMs = DEFAULT_PHYSICS_PARAMS.wind.cutOutMs,
  drivetrainEfficiency = DEFAULT_PHYSICS_PARAMS.wind.drivetrainEfficiency,
  yawLossFactor = 1.0,
}) {
  const v = Math.max(0, windSpeedMs);
  if (ratedCapacityKw <= 0 || v < cutInMs || v >= cutOutMs) {
    return {
      powerKw: 0,
      efficiencyPct: 0,
      cutOut: v >= cutOutMs,
      belowCutIn: v < cutInMs,
    };
  }
  const rho = estimateAirDensity(ambientTempC);
  const densityRatio = clamp(rho / DEFAULT_PHYSICS_PARAMS.wind.airDensityRefKgM3, 0.85, 1.15);

  let normalized;
  if (v >= ratedMs) {
    normalized = 1.0;
  } else {
    const denom = Math.max(0.001, ratedMs ** 3 - cutInMs ** 3);
    normalized = (v ** 3 - cutInMs ** 3) / denom;
  }
  const kw = clamp(ratedCapacityKw * normalized * densityRatio * drivetrainEfficiency * yawLossFactor, 0, ratedCapacityKw);
  const effPct = normalized > 0.001 ? clamp((kw / (ratedCapacityKw * normalized)) * 100, 0, 100) : 0;

  return {
    powerKw: round(kw, 3),
    efficiencyPct: round(effPct, 2),
    cutOut: false,
    belowCutIn: false,
  };
}

/**
 * Single-step energy-conserving battery dispatch update.
 * requestedNetKw > 0 => charge request (surplus renewable power)
 * requestedNetKw < 0 => discharge request (cover deficit / shave peak)
 */
export function stepBatteryState({
  socPct,
  energyCapacityKwh,
  ratedPowerKw,
  requestedNetKw,
  dtHours = 1,
  minSocPct = DEFAULT_PHYSICS_PARAMS.battery.minSocPct,
  maxSocPct = DEFAULT_PHYSICS_PARAMS.battery.maxSocPct,
  chargeEfficiency = DEFAULT_PHYSICS_PARAMS.battery.chargeEfficiency,
  dischargeEfficiency = DEFAULT_PHYSICS_PARAMS.battery.dischargeEfficiency,
  selfDischargePerHour = DEFAULT_PHYSICS_PARAMS.battery.selfDischargePerHour,
}) {
  const cap = Math.max(0.001, energyCapacityKwh);
  const safeSocPct = Number.isFinite(socPct) ? clamp(socPct, 0, 100) : 0;
  const currentEnergyKwh = (safeSocPct / 100) * cap;
  if (!Number.isFinite(dtHours) || dtHours <= 0 || !Number.isFinite(ratedPowerKw) || ratedPowerKw <= 0) {
    return {
      nextSocPct: round(safeSocPct, 3),
      actualPowerKw: 0,
      energyThroughputKwh: 0,
      conversionLossKwh: 0,
      energyStoredKwh: round(currentEnergyKwh, 3),
    };
  }
  const afterSelfDischarge = currentEnergyKwh * Math.max(0, 1 - selfDischargePerHour * dtHours);
  const minEnergyKwh = (minSocPct / 100) * cap;
  const maxEnergyKwh = (maxSocPct / 100) * cap;

  let actualBatteryKw = 0; // + = charging (consuming from bus), - = discharging (supplying bus)
  let nextEnergyKwh = afterSelfDischarge;

  if (requestedNetKw > 0) {
    const headroomKwh = Math.max(0, maxEnergyKwh - afterSelfDischarge);
    const maxInputKwByEnergy = headroomKwh / (chargeEfficiency * dtHours);
    actualBatteryKw = Math.min(requestedNetKw, ratedPowerKw, maxInputKwByEnergy);
    nextEnergyKwh = afterSelfDischarge + actualBatteryKw * chargeEfficiency * dtHours;
  } else if (requestedNetKw < 0) {
    const availableKwh = Math.max(0, afterSelfDischarge - minEnergyKwh);
    const maxOutputKwByEnergy = (availableKwh * dischargeEfficiency) / dtHours;
    const dischargeKw = Math.min(Math.abs(requestedNetKw), ratedPowerKw, maxOutputKwByEnergy);
    actualBatteryKw = -dischargeKw;
    nextEnergyKwh = afterSelfDischarge - (dischargeKw / dischargeEfficiency) * dtHours;
  }

  nextEnergyKwh = clamp(nextEnergyKwh, 0, cap);
  const nextSocPct = (nextEnergyKwh / cap) * 100;
  const lossKwh =
    actualBatteryKw > 0
      ? actualBatteryKw * dtHours * (1 - chargeEfficiency)
      : Math.abs(actualBatteryKw) * dtHours * (1 / dischargeEfficiency - 1);

  const normalizedPowerKw = Math.abs(actualBatteryKw) < 1e-9 ? 0 : round(actualBatteryKw, 3);
  return {
    nextSocPct: round(nextSocPct, 3),
    actualPowerKw: normalizedPowerKw, // +charge / -discharge
    energyThroughputKwh: round(Math.abs(actualBatteryKw) * dtHours, 4),
    conversionLossKwh: round(lossKwh, 4),
    energyStoredKwh: round(nextEnergyKwh, 3),
  };
}

/**
 * Derive electrical voltage/current consistent with P = V * I * pf (single/3-phase equivalent).
 */
export function deriveElectricals(powerKw, nominalVoltageV, { powerFactor = 0.96, driftRatio = 0 } = {}) {
  const voltageV = round(nominalVoltageV * (1 + clamp(driftRatio, -0.06, 0.06)), 2);
  const currentA = voltageV > 0 ? round((Math.abs(powerKw) * 1000) / (voltageV * powerFactor), 2) : 0;
  const frequencyHz = round(50.0 + clamp(driftRatio * 1.8, -0.25, 0.25), 3);
  return { voltageV, currentA, frequencyHz, powerFactor: round(powerFactor, 3) };
}

/**
 * Deterministic climatology model for a site hour (used when offline or seeding historical data).
 * Returns clear-sky-modulated irradiance, diurnal ambient temperature, wind speed, and cloud cover.
 */
export function synthesizeSiteWeather(timestampMs, { latitude = 17.385, rng = Math.random } = {}) {
  const d = new Date(timestampMs);
  // Approximate local solar hour using UTC offset inferred cleanly for tropical/subtropical Indian default
  const utcHours = d.getUTCHours() + d.getUTCMinutes() / 60;
  const localHour = (utcHours + 5.5) % 24;
  const dayOfYear = Math.floor((timestampMs - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86_400_000);

  // Smooth multi-day weather wave (cloudiness & wind regimes)
  const synopticWave = 0.5 + 0.5 * Math.sin((dayOfYear * 2 * Math.PI) / 6.5 + 0.6);
  const cloudNoise = (rng() - 0.5) * 22;
  const cloudCoverPct = clamp(synopticWave * 55 + cloudNoise, 0, 98);

  // Clear-sky irradiance curve (sunrise ~6:00, sunset ~18:15)
  const seasonalDecl = 0.14 * Math.cos(((dayOfYear - 172) * 2 * Math.PI) / 365);
  const latScale = clamp(Math.cos(((latitude - 17) * Math.PI) / 180), 0.55, 1.05);
  const solarElevation = Math.sin(((localHour - 6) * Math.PI) / 12);
  const clearSkyWm2 = solarElevation > 0 ? (980 + 110 * seasonalDecl) * latScale * (solarElevation ** 1.15) : 0;
  // Cloud attenuation (Kasten-Czeplak simplified)
  const cloudFactor = 1 - 0.68 * ((cloudCoverPct / 100) ** 2.2);
  const irradianceWm2 = Math.max(0, clearSkyWm2 * cloudFactor * (0.95 + rng() * 0.1));

  // Diurnal ambient temperature peaking ~14:30 local time
  const tempBase = 26.5 + 4.5 * Math.cos(((dayOfYear - 135) * 2 * Math.PI) / 365);
  const tempDiurnal = 6.2 * Math.sin(((localHour - 8.5) * Math.PI) / 12);
  const ambientTempC = tempBase + tempDiurnal + (rng() - 0.5) * 1.4;

  // Wind speed regime: evening/night trade breeze + multi-day synoptic gust pattern
  const windBase = 4.2 + 3.4 * Math.sin((dayOfYear * 2 * Math.PI) / 5.2 + 1.8);
  const windDiurnal = 2.6 * Math.sin(((localHour - 11) * Math.PI) / 12) + 1.4 * Math.cos(((localHour - 19) * Math.PI) / 6);
  const gust = (rng() - 0.35) * 2.4;
  const windSpeedMs = clamp(windBase + windDiurnal + gust, 0.5, 27.5);

  return {
    irradianceWm2: round(irradianceWm2, 1),
    ambientTempC: round(ambientTempC, 2),
    windSpeedMs: round(windSpeedMs, 2),
    cloudCoverPct: round(cloudCoverPct, 1),
  };
}

/**
 * Realistic site load demand curve (kW) with morning & evening peaks, weekday/weekend split.
 */
export function synthesizeSiteLoadKw(timestampMs, { basePeakKw = 82, rng = Math.random } = {}) {
  const d = new Date(timestampMs);
  const localHour = (d.getUTCHours() + d.getUTCMinutes() / 60 + 5.5) % 24;
  const dayOfWeek = d.getUTCDay();
  const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

  const baseLoad = 0.34;
  const morningRamp = 0.28 * Math.exp(-((localHour - 9.5) ** 2) / 6.5);
  const afternoonFlat = 0.24 * Math.exp(-((localHour - 14.5) ** 2) / 10);
  const eveningPeak = 0.36 * Math.exp(-((localHour - 19.5) ** 2) / 5.0);
  const weekendFactor = isWeekend ? 0.82 : 1.0;

  const factor = (baseLoad + morningRamp + afternoonFlat + eveningPeak) * weekendFactor;
  const noise = 1 + (rng() - 0.5) * 0.1;
  return round(clamp(basePeakKw * factor * noise, basePeakKw * 0.22, basePeakKw * 1.15), 3);
}
