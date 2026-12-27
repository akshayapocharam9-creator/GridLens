import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clamp, round } from '../backend/src/services/physics.js';
import { computeForecastMetrics, fitRidgeRegression } from '../backend/src/services/forecasting.js';
import { computeSolarElevationDeg } from '../backend/src/services/benchmarkForecast.js';
import {
  computeSolarPosition,
  convertNwpToPvAcKw,
  transposeToPoa,
} from '../backend/src/services/solarPhysics.js';
import { runRollingHorizonDispatch, solveDispatchHorizon } from '../backend/src/services/lpOptimizer.js';

const HOUR_MS = 3_600_000;

// PVDAQ System 2107 configuration (passed explicitly — NOT hardcoded in solarPhysics.js)
const SITE_CONFIG = {
  siteId: 'pvdaq_2107',
  latitude: 38.996306,
  longitude: -122.134111,
  tiltDeg: 25.0,
  surfaceAzimuthDeg: 180.0, // Standard: 0=N, 90=E, 180=S, 270=W
  openMeteoAzimuthDeg: 0.0, // Open-Meteo: 0=South
  albedo: 0.2,
  dcCapacityKw: 893.0,
  listedNominalAcKw: 662.4, // 24 x ABB TRIO-27.6-TL-OUTD-S1B from 2107_system_metadata.json
  empiricalSensitivityAcKw: 705.0,
};

const NIGHT_THRESHOLD_DEG = -2.0;
const MODELS = ['gfs_seamless', 'icon_seamless', 'ecmwf_ifs025'];

// Exact Phase 6C-r1 controlled common window & contiguous 1,154-hour test timeline
const COMMON_START_MS = Date.parse('2024-03-07T00:00:00Z');
const TEST_START_MS = Date.parse('2024-09-15T05:00:00Z');
const TEST_END_MS = Date.parse('2024-11-02T06:00:00Z');
const EXPECTED_TEST_HOURS = 1154;

// Trailing PR parameters (strictly causal, fixed before viewing test results)
const TRAILING_PR_WINDOW_HOURS = 14 * 24;
const TRAILING_PR_MIN_POWER_KW = 150;
const TRAILING_PR_MIN_SAMPLES = 20;
const TRAILING_PR_BOUNDS = [0.5, 1.3];

const round2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
const round3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);
const round4 = (x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null);

function loadSimpleCsv(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/);
  const headers = lines[0].split(',');
  return lines.slice(1).map((line) => {
    const vals = line.split(',');
    const obj = {};
    headers.forEach((h, i) => { obj[h] = vals[i] ?? ''; });
    return obj;
  });
}

function toOptNum(v) {
  if (v === '' || v === null || v === undefined) return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function calendarFeatures(tsMs) {
  const d = new Date(tsMs);
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60;
  const startOfYear = Date.UTC(d.getUTCFullYear(), 0, 1);
  const doy = Math.floor((tsMs - startOfYear) / 86_400_000) + 1;
  const hrRad = (2 * Math.PI * hour) / 24;
  const doyRad = (2 * Math.PI * doy) / 365.25;
  return [Math.sin(hrRad), Math.cos(hrRad), Math.sin(doyRad), Math.cos(doyRad)];
}

function meanOfValidWindow(byHourMs, endMs, hours = 24, minValid = 20) {
  let sum = 0;
  let cnt = 0;
  for (let k = 0; k < hours; k += 1) {
    const r = byHourMs.get(endMs - k * HOUR_MS);
    if (r && r.isComplete && Number.isFinite(r.powerKw)) {
      sum += r.powerKw;
      cnt += 1;
    }
  }
  return cnt >= minValid ? sum / cnt : null;
}

function quantile(arr, q) {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  return s[clamp(Math.floor(s.length * q), 0, s.length - 1)];
}

function getCaExportTariffUsd(tsIso) {
  const d = new Date(tsIso);
  const localHour = (d.getUTCHours() - 7 + 24) % 24;
  if (localHour >= 16 && localHour < 21) return 0.18;
  if (localHour >= 21) return 0.08;
  return 0.04;
}

// =========================================================================
// 1. Load PVDAQ 2107 meter observations, Phase 6A NWP, and Phase 6D instant
// =========================================================================
const pvByMs = new Map();
for (const r of loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_hourly.csv'))) {
  const tsMs = Date.parse(r.ts);
  pvByMs.set(tsMs, {
    ts: r.ts,
    tsMs,
    powerKw: toOptNum(r.power_kw),
    isComplete: r.is_complete_hour === '1',
    hasIrradiance: r.has_irradiance === '1',
    poaWm2: r.has_irradiance === '1' ? toOptNum(r.poa_irradiance_wm2) : NaN,
    ambientTempC: toOptNum(r.ambient_temp_c),
    windSpeedMs: toOptNum(r.wind_speed_ms),
  });
}

// Phase 6A archived NWP (untouched source)
const nwp6aByModel = Object.fromEntries(MODELS.map((m) => [m, new Map()]));
for (const r of loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv'))) {
  const m = nwp6aByModel[r.model];
  if (!m) continue;
  const issuedMs = Date.parse(r.issued_at);
  const validMs = Date.parse(r.valid_at);
  assert.ok(Number.isFinite(issuedMs) && Number.isFinite(validMs) && issuedMs < validMs);
  m.set(validMs, {
    siteId: r.site_id,
    model: r.model,
    source: r.source,
    issuedMs,
    validMs,
    leadHours: toOptNum(r.lead_hours),
    ghiWm2: toOptNum(r.ghi_wm2),
    ghiInstantWm2: toOptNum(r.ghi_instant_wm2),
    dniWm2: toOptNum(r.dni_wm2),          // Phase 6A hour-ending mean
    dhiWm2: toOptNum(r.dhi_wm2),          // Phase 6A hour-ending mean
    ambientTempC: toOptNum(r.ambient_temp_c),
    cloudCoverPct: toOptNum(r.cloud_cover_pct),
    windSpeed10mMs: toOptNum(r.wind_speed_10m_ms),
  });
}

// Phase 6D instantaneous DNI, DHI, and independent GTI cross-check
const nwp6dByModel = Object.fromEntries(MODELS.map((m) => [m, new Map()]));
for (const r of loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_nwp_phase6d_instant.csv'))) {
  const m = nwp6dByModel[r.model];
  if (!m) continue;
  const issuedMs = Date.parse(r.issued_at);
  const validMs = Date.parse(r.valid_at);
  assert.ok(Number.isFinite(issuedMs) && Number.isFinite(validMs) && issuedMs < validMs);
  m.set(validMs, {
    siteId: r.site_id,
    model: r.model,
    issuedMs,
    validMs,
    dniInstantWm2: toOptNum(r.dni_instant_wm2),
    dhiInstantWm2: toOptNum(r.dhi_instant_wm2),
    gtiInstantWm2: toOptNum(r.gti_instant_wm2), // STRICTLY independent cross-check only!
  });
}

// Merged view per model/timestamp keeping mean vs instant explicitly separated
function getMergedNwp(modelName, validMs) {
  const a = nwp6aByModel[modelName].get(validMs);
  const d = nwp6dByModel[modelName].get(validMs);
  if (!a || !d) return null;
  if (a.issuedMs !== d.issuedMs) return null;
  return { ...a, dniInstantWm2: d.dniInstantWm2, dhiInstantWm2: d.dhiInstantWm2, gtiInstantWm2: d.gtiInstantWm2 };
}

function hasValidLegacy6aNwp(n) {
  return Boolean(
    n &&
    Number.isFinite(n.ghiInstantWm2) &&
    Number.isFinite(n.ghiWm2) &&
    Number.isFinite(n.dniWm2) &&
    Number.isFinite(n.dhiWm2) &&
    Number.isFinite(n.ambientTempC) &&
    Number.isFinite(n.cloudCoverPct) &&
    Number.isFinite(n.windSpeed10mMs)
  );
}

// STRICT completeness guard — NEVER silently replace missing DNI/DHI with 0!
function classifyTranspositionInput(n, mode = 'instant') {
  if (!n) return { complete: false, reason: 'missing_nwp_record' };
  const ghi = n.ghiInstantWm2;
  const dni = mode === 'instant' ? n.dniInstantWm2 : n.dniWm2;
  const dhi = mode === 'instant' ? n.dhiInstantWm2 : n.dhiWm2;
  const missing = [];
  if (!Number.isFinite(ghi)) missing.push('ghi');
  if (!Number.isFinite(dni)) missing.push('dni');
  if (!Number.isFinite(dhi)) missing.push('dhi');
  if (missing.length) return { complete: false, reason: `missing_${missing.join('_')}` };
  if (ghi < 0 || dni < 0 || dhi < 0) return { complete: false, reason: 'negative_irradiance' };
  return { complete: true, ghi, dni, dhi };
}

function computeStrictPoa(tsMs, n, { model = 'hay_davies', mode = 'instant' } = {}) {
  const cls = classifyTranspositionInput(n, mode);
  if (!cls.complete) {
    return { isValid: false, reason: cls.reason, poaTotalWm2: null };
  }
  const solarPos = computeSolarPosition(tsMs, SITE_CONFIG.latitude, SITE_CONFIG.longitude);
  const res = transposeToPoa({
    ghiWm2: cls.ghi,
    dniWm2: cls.dni,
    dhiWm2: cls.dhi,
    solarPos,
    tiltDeg: SITE_CONFIG.tiltDeg,
    surfaceAzimuthDeg: SITE_CONFIG.surfaceAzimuthDeg,
    albedo: SITE_CONFIG.albedo,
    model,
    dayOfYear: solarPos.dayOfYear,
  });
  return { ...res, solarPos, reason: null };
}

// =========================================================================
// 2. Contiguous 1,154h timeline + purged chronological split boundaries
// =========================================================================
const realizedSteps = [];
let poaPresentCount = 0;
let poaMissingCount = 0;
for (let tsMs = TEST_START_MS; tsMs <= TEST_END_MS; tsMs += HOUR_MS) {
  const row = pvByMs.get(tsMs);
  assert.ok(row && row.isComplete && Number.isFinite(row.powerKw), `Missing complete meter hour at ${new Date(tsMs).toISOString()}`);
  if (row.hasIrradiance && Number.isFinite(row.poaWm2)) poaPresentCount += 1;
  else poaMissingCount += 1;
  const tsIso = new Date(tsMs).toISOString();
  const exportRate = getCaExportTariffUsd(tsIso);
  realizedSteps.push({
    ts: tsIso,
    tsMs,
    genKw: row.powerKw,
    loadKw: 0,
    importRate: round4(exportRate + 0.03),
    exportRate,
  });
}
assert.equal(realizedSteps.length, EXPECTED_TEST_HOURS);
for (let i = 1; i < realizedSteps.length; i += 1) {
  assert.equal(realizedSteps[i].tsMs - realizedSteps[i - 1].tsMs, HOUR_MS);
}

const preTestTimes = [...pvByMs.keys()]
  .filter((ms) => ms >= COMMON_START_MS && ms < TEST_START_MS)
  .sort((a, b) => a - b);
const trainCutoffMs = preTestTimes[Math.floor(preTestTimes.length * 0.75)];
const trainTimes = preTestTimes.filter((ms) => ms <= trainCutoffMs);
const valTimes = preTestTimes.filter((ms) => ms > trainCutoffMs + 24 * HOUR_MS && ms < TEST_START_MS);

// Decision 2: Training-calibrated effective AC ceiling (strictly pre-validation, pre-test!)
const trainPowers = trainTimes
  .map((ms) => pvByMs.get(ms))
  .filter((r) => r && r.isComplete && Number.isFinite(r.powerKw))
  .map((r) => r.powerKw);
assert.ok(trainPowers.length > 2000);
const trainMaxAcKw = round2(Math.max(...trainPowers));
const trainP999AcKw = round2(quantile(trainPowers, 0.999));
const trainP995AcKw = round2(quantile(trainPowers, 0.995));
const trainP99AcKw = round2(quantile(trainPowers, 0.99));

// Check 15-min raw meter stats strictly before cutoff vs full year for documentation transparency
const AC_CEILINGS = {
  A_listed_nominal_662_4kw: {
    id: 'A_listed_nominal_662_4kw',
    label: 'Listed nominal inverter capacity (24 × 27.6 kW)',
    classification: 'manufacturer_metadata_nominal',
    acCeilingKw: SITE_CONFIG.listedNominalAcKw,
  },
  B_train_calibrated_ceiling: {
    id: 'B_train_calibrated_ceiling',
    label: `Training-calibrated effective AC ceiling (max of train hours <= ${new Date(trainCutoffMs).toISOString().slice(0, 10)})`,
    classification: 'training_period_calibrated_only',
    acCeilingKw: trainMaxAcKw,
    trainStats: {
      samples: trainPowers.length,
      maxKw: trainMaxAcKw,
      p999Kw: trainP999AcKw,
      p995Kw: trainP995AcKw,
      p99Kw: trainP99AcKw,
      hoursAboveListedNominal: trainPowers.filter((p) => p > SITE_CONFIG.listedNominalAcKw).length,
      hoursAbove700Kw: trainPowers.filter((p) => p > 700).length,
    },
  },
  C_empirical_sensitivity_705kw: {
    id: 'C_empirical_sensitivity_705kw',
    label: 'Empirical sensitivity assumption (705 kW)',
    classification: 'empirical_sensitivity_assumption_not_verified_rating',
    acCeilingKw: SITE_CONFIG.empiricalSensitivityAcKw,
  },
};

function clampSolar(rawPred, targetMs, ceilingKw = SITE_CONFIG.dcCapacityKw * 1.1) {
  if (computeSolarElevationDeg(targetMs, SITE_CONFIG.latitude, SITE_CONFIG.longitude) < NIGHT_THRESHOLD_DEG) {
    return 0;
  }
  return clamp(rawPred, 0, ceilingKw);
}

// =========================================================================
// 3. Evaluation A — Irradiance Transposition (strictly separated from AC!)
// =========================================================================
function computeErrStats(pairs) {
  if (!pairs.length) return { samples: 0, mae: null, rmse: null, bias: null };
  let absSum = 0, sqSum = 0, diffSum = 0;
  for (const [pred, obs] of pairs) {
    const e = pred - obs;
    absSum += Math.abs(e);
    sqSum += e * e;
    diffSum += e;
  }
  const n = pairs.length;
  return {
    samples: n,
    mae: round2(absSum / n),
    rmse: round2(Math.sqrt(sqSum / n)),
    bias: round2(diffSum / n),
  };
}

function evaluateTransposition(modelName, windowStartMs, windowEndMs, label) {
  const buckets = {
    rawGhiInstant: [],
    poaIsotropicInstant: [],
    poaHayDaviesInstant: [],
    poaHayDaviesPhase6aMeanSensitivity: [],
    openMeteoGtiInstantCrossCheck: [],
  };
  const monthly = {};
  const elevBins = { '0_15': { raw: [], hd: [], iso: [], gti: [] }, '15_30': { raw: [], hd: [], iso: [], gti: [] }, '30_45': { raw: [], hd: [], iso: [], gti: [] }, '45_plus': { raw: [], hd: [], iso: [], gti: [] } };
  const excludedReasons = {};
  let totalClockHours = 0;
  let evaluatedDaylightHours = 0;
  let obsPoaMissingHours = 0;
  let nightHoursExcluded = 0;

  for (let tsMs = windowStartMs; tsMs <= windowEndMs; tsMs += HOUR_MS) {
    totalClockHours += 1;
    const pv = pvByMs.get(tsMs);
    if (!pv || !pv.hasIrradiance || !Number.isFinite(pv.poaWm2)) {
      obsPoaMissingHours += 1;
      continue;
    }
    const solarPos = computeSolarPosition(tsMs, SITE_CONFIG.latitude, SITE_CONFIG.longitude);
    if (solarPos.elevationDeg <= 0) {
      nightHoursExcluded += 1;
      continue;
    }

    const n = getMergedNwp(modelName, tsMs);
    const hdInst = computeStrictPoa(tsMs, n, { model: 'hay_davies', mode: 'instant' });
    const isoInst = computeStrictPoa(tsMs, n, { model: 'isotropic', mode: 'instant' });
    const hdMean = computeStrictPoa(tsMs, n, { model: 'hay_davies', mode: 'mean' });
    const hasGti = n && Number.isFinite(n.gtiInstantWm2) && n.gtiInstantWm2 >= 0;

    if (!hdInst.isValid || !isoInst.isValid || !hdMean.isValid || !hasGti) {
      const r = !hdInst.isValid ? hdInst.reason : (!hasGti ? 'missing_gti_crosscheck' : hdMean.reason);
      excludedReasons[r] = (excludedReasons[r] || 0) + 1;
      continue;
    }

    // Strict causality: archived forecast issued before target day
    assert.ok(n.issuedMs <= tsMs - 24 * HOUR_MS, 'Non-causal NWP in transposition check');

    evaluatedDaylightHours += 1;
    const obs = pv.poaWm2;
    buckets.rawGhiInstant.push([n.ghiInstantWm2, obs]);
    buckets.poaIsotropicInstant.push([isoInst.poaTotalWm2, obs]);
    buckets.poaHayDaviesInstant.push([hdInst.poaTotalWm2, obs]);
    buckets.poaHayDaviesPhase6aMeanSensitivity.push([hdMean.poaTotalWm2, obs]);
    buckets.openMeteoGtiInstantCrossCheck.push([n.gtiInstantWm2, obs]);

    const ym = pv.ts.slice(0, 7);
    if (!monthly[ym]) monthly[ym] = { raw: [], hd: [], iso: [], gti: [], hdVsGti: [] };
    monthly[ym].raw.push([n.ghiInstantWm2, obs]);
    monthly[ym].hd.push([hdInst.poaTotalWm2, obs]);
    monthly[ym].iso.push([isoInst.poaTotalWm2, obs]);
    monthly[ym].gti.push([n.gtiInstantWm2, obs]);
    monthly[ym].hdVsGti.push([hdInst.poaTotalWm2, n.gtiInstantWm2]);

    const bin = solarPos.elevationDeg < 15 ? '0_15' : solarPos.elevationDeg < 30 ? '15_30' : solarPos.elevationDeg < 45 ? '30_45' : '45_plus';
    elevBins[bin].raw.push([n.ghiInstantWm2, obs]);
    elevBins[bin].hd.push([hdInst.poaTotalWm2, obs]);
    elevBins[bin].iso.push([isoInst.poaTotalWm2, obs]);
    elevBins[bin].gti.push([n.gtiInstantWm2, obs]);
  }

  // Independent cross-check: solarPhysics Hay-Davies vs Open-Meteo GTI_instant (not vs obs POA)
  const hdVsGtiPairs = Object.values(monthly).flatMap((m) => m.hdVsGti);
  const excludedNwpTotal = Object.values(excludedReasons).reduce((s, v) => s + v, 0);

  return {
    windowLabel: label,
    from: new Date(windowStartMs).toISOString(),
    to: new Date(windowEndMs).toISOString(),
    coverage: {
      totalClockHours,
      obsPoaMissingHours,
      nightHoursExcluded,
      excludedIncompleteNwpHours: excludedNwpTotal,
      excludedReasons,
      evaluatedDaylightHours,
      missingRatePct: round2(((obsPoaMissingHours + excludedNwpTotal) / totalClockHours) * 100),
    },
    metricsVsMeasuredPoa: Object.fromEntries(
      Object.entries(buckets).map(([k, pairs]) => [k, computeErrStats(pairs)])
    ),
    independentCheckHayDaviesVsOpenMeteoGti: computeErrStats(hdVsGtiPairs),
    monthlyBiasWm2: Object.fromEntries(
      Object.entries(monthly).sort().map(([ym, obj]) => [ym, {
        samples: obj.raw.length,
        rawGhiBias: computeErrStats(obj.raw).bias,
        isotropicBias: computeErrStats(obj.iso).bias,
        hayDaviesBias: computeErrStats(obj.hd).bias,
        openMeteoGtiBias: computeErrStats(obj.gti).bias,
        hayDaviesRmse: computeErrStats(obj.hd).rmse,
        rawGhiRmse: computeErrStats(obj.raw).rmse,
      }])
    ),
    elevationBinBiasWm2: Object.fromEntries(
      Object.entries(elevBins).map(([bin, obj]) => [bin, {
        samples: obj.raw.length,
        rawGhiBias: computeErrStats(obj.raw).bias,
        isotropicBias: computeErrStats(obj.iso).bias,
        hayDaviesBias: computeErrStats(obj.hd).bias,
        openMeteoGtiBias: computeErrStats(obj.gti).bias,
        hayDaviesRmse: computeErrStats(obj.hd).rmse,
        rawGhiRmse: computeErrStats(obj.raw).rmse,
      }])
    ),
  };
}

// =========================================================================
// 4. Training-only fitting helpers (ZERO validation/test leakage!)
// =========================================================================
function fitTrainingOnlyDerate(modelName, { poaModel = 'hay_davies', tempModel = 'faiman', acCeilingKw }) {
  let num = 0;
  let den = 0;
  let samples = 0;
  for (const targetMs of trainTimes) {
    const pv = pvByMs.get(targetMs);
    if (!pv?.isComplete || !Number.isFinite(pv.powerKw)) continue;
    const originMs = targetMs - 24 * HOUR_MS;
    const n = getMergedNwp(modelName, targetMs);
    if (!n || n.issuedMs > originMs || !Number.isFinite(n.ambientTempC) || !Number.isFinite(n.windSpeed10mMs)) continue;
    const poaRes = computeStrictPoa(targetMs, n, { model: poaModel, mode: 'instant' });
    if (!poaRes.isValid || poaRes.isNight) continue;
    const rawConv = convertNwpToPvAcKw({
      poaWm2: poaRes.poaTotalWm2,
      ambientTempC: n.ambientTempC,
      windSpeedMs: n.windSpeed10mMs,
      dcCapacityKw: SITE_CONFIG.dcCapacityKw,
      acCeilingKw: SITE_CONFIG.dcCapacityKw * 2, // unclipped for linear derate fit
      systemDerate: 1.0,
      tempModel,
    });
    // Exclude near-clipping hours so inverter saturation does not bias the linear derate factor
    if (rawConv.acPreClipKw < 20 || pv.powerKw >= acCeilingKw * 0.95) continue;
    num += rawConv.acPreClipKw * pv.powerKw;
    den += rawConv.acPreClipKw * rawConv.acPreClipKw;
    samples += 1;
  }
  const derate = den > 0 ? clamp(num / den, 0.5, 1.25) : 1.0;
  return { systemDerate: round4(derate), trainSamples: samples };
}

function trainHistoryRidge() {
  const xs = [];
  const ys = [];
  for (const targetMs of trainTimes) {
    const tRow = pvByMs.get(targetMs);
    const originMs = targetMs - 24 * HOUR_MS;
    const oRow = pvByMs.get(originMs);
    const b168 = pvByMs.get(targetMs - 168 * HOUR_MS);
    const ma24 = meanOfValidWindow(pvByMs, originMs, 24, 20);
    if (!tRow?.isComplete || !oRow?.isComplete || !b168?.isComplete || ma24 === null) continue;
    xs.push([oRow.powerKw, b168.powerKw, ma24, ...calendarFeatures(targetMs)]);
    ys.push(tRow.powerKw);
  }
  return { model: fitRidgeRegression(xs, ys, 1.5), trainSamples: xs.length };
}

function trainRawGhiNwpRidge(modelName) {
  const nwpMap = nwp6aByModel[modelName];
  const xs = [];
  const ys = [];
  for (const targetMs of trainTimes) {
    const tRow = pvByMs.get(targetMs);
    const originMs = targetMs - 24 * HOUR_MS;
    const oRow = pvByMs.get(originMs);
    const b168 = pvByMs.get(targetMs - 168 * HOUR_MS);
    const ma24 = meanOfValidWindow(pvByMs, originMs, 24, 20);
    const nwp = nwpMap.get(targetMs);
    if (!tRow?.isComplete || !oRow?.isComplete || !b168?.isComplete || ma24 === null || !hasValidLegacy6aNwp(nwp)) continue;
    assert.ok(nwp.issuedMs <= originMs);
    xs.push([
      nwp.ghiInstantWm2, nwp.ghiWm2, nwp.dniWm2, nwp.dhiWm2,
      nwp.ambientTempC, nwp.cloudCoverPct, nwp.windSpeed10mMs,
      nwp.ghiInstantWm2 * nwp.ambientTempC * 0.01,
      oRow.powerKw, b168.powerKw, ma24, ...calendarFeatures(targetMs),
    ]);
    ys.push(tRow.powerKw);
  }
  return { model: fitRidgeRegression(xs, ys, 1.5), trainSamples: xs.length };
}

function trainPhysicsPoaRidge(modelName, { systemDerate, acCeilingKw, poaModel = 'hay_davies', tempModel = 'faiman' }) {
  const xs = [];
  const ys = [];
  for (const targetMs of trainTimes) {
    const tRow = pvByMs.get(targetMs);
    const originMs = targetMs - 24 * HOUR_MS;
    const oRow = pvByMs.get(originMs);
    const b168 = pvByMs.get(targetMs - 168 * HOUR_MS);
    const ma24 = meanOfValidWindow(pvByMs, originMs, 24, 20);
    const n = getMergedNwp(modelName, targetMs);
    if (!tRow?.isComplete || !oRow?.isComplete || !b168?.isComplete || ma24 === null || !n) continue;
    if (!Number.isFinite(n.ambientTempC) || !Number.isFinite(n.cloudCoverPct) || !Number.isFinite(n.windSpeed10mMs)) continue;
    assert.ok(n.issuedMs <= originMs);
    const poaRes = computeStrictPoa(targetMs, n, { model: poaModel, mode: 'instant' });
    if (!poaRes.isValid) continue;
    const conv = convertNwpToPvAcKw({
      poaWm2: poaRes.poaTotalWm2,
      ambientTempC: n.ambientTempC,
      windSpeedMs: n.windSpeed10mMs,
      dcCapacityKw: SITE_CONFIG.dcCapacityKw,
      acCeilingKw,
      systemDerate,
      tempModel,
    });
    xs.push([
      conv.acPowerKw,
      poaRes.poaTotalWm2,
      conv.cellTempC,
      poaRes.poaTotalWm2 * conv.cellTempC * 0.01,
      n.cloudCoverPct,
      n.windSpeed10mMs,
      oRow.powerKw,
      b168.powerKw,
      ma24,
      ...calendarFeatures(targetMs),
    ]);
    ys.push(tRow.powerKw);
  }
  return { model: fitRidgeRegression(xs, ys, 1.5), trainSamples: xs.length };
}

function trainOracleRidge() {
  const xs = [];
  const ys = [];
  for (const targetMs of trainTimes) {
    const tRow = pvByMs.get(targetMs);
    const originMs = targetMs - 24 * HOUR_MS;
    const oRow = pvByMs.get(originMs);
    const b168 = pvByMs.get(targetMs - 168 * HOUR_MS);
    const ma24 = meanOfValidWindow(pvByMs, originMs, 24, 20);
    if (!tRow?.isComplete || !tRow.hasIrradiance || !Number.isFinite(tRow.poaWm2) || !Number.isFinite(tRow.ambientTempC)) continue;
    if (!oRow?.isComplete || !b168?.isComplete || ma24 === null) continue;
    xs.push([tRow.poaWm2, tRow.poaWm2 * tRow.ambientTempC * 0.01, tRow.ambientTempC, oRow.powerKw, b168.powerKw, ma24, ...calendarFeatures(targetMs)]);
    ys.push(tRow.powerKw);
  }
  return { model: fitRidgeRegression(xs, ys, 1.5), trainSamples: xs.length };
}

// Pure physics prediction for a single timestamp (strictly checks completeness & causality)
function predictPhysicsAc(tsMs, modelName, { systemDerate, acCeilingKw, poaModel = 'hay_davies', tempModel = 'faiman', mode = 'instant' }) {
  const n = getMergedNwp(modelName, tsMs);
  if (!n || !Number.isFinite(n.ambientTempC) || !Number.isFinite(n.windSpeed10mMs)) {
    return { valid: false, reason: 'missing_nwp_temp_or_wind', acPowerKw: null, issuedMs: n?.issuedMs ?? null };
  }
  const poaRes = computeStrictPoa(tsMs, n, { model: poaModel, mode });
  if (!poaRes.isValid) {
    return { valid: false, reason: poaRes.reason, acPowerKw: null, issuedMs: n.issuedMs };
  }
  const conv = convertNwpToPvAcKw({
    poaWm2: poaRes.poaTotalWm2,
    ambientTempC: n.ambientTempC,
    windSpeedMs: n.windSpeed10mMs,
    dcCapacityKw: SITE_CONFIG.dcCapacityKw,
    acCeilingKw,
    systemDerate,
    tempModel,
  });
  return { valid: true, ...conv, poaTotalWm2: poaRes.poaTotalWm2, nwp: n, issuedMs: n.issuedMs };
}

// Strictly causal trailing Performance Ratio estimator — ONLY observations with tsMs <= originMs - 1h!
function computeCausalTrailingPr(originMs, modelName, physCache) {
  let obsSum = 0;
  let predSum = 0;
  let count = 0;
  for (let h = 1; h <= TRAILING_PR_WINDOW_HOURS; h += 1) {
    const tauMs = originMs - h * HOUR_MS;
    assert.ok(tauMs < originMs, 'Trailing PR leaked non-past timestamp!');
    const pv = pvByMs.get(tauMs);
    if (!pv?.isComplete || !Number.isFinite(pv.powerKw)) continue;
    const p = physCache.get(tauMs);
    if (!p?.valid || p.acPowerKw < TRAILING_PR_MIN_POWER_KW) continue;
    // Also ensure the past hour's forecast was issued strictly before that past hour's day
    if (p.issuedMs > tauMs - 24 * HOUR_MS) continue;
    obsSum += pv.powerKw;
    predSum += p.acPowerKw;
    count += 1;
  }
  if (count < TRAILING_PR_MIN_SAMPLES || predSum <= 0) {
    return { ready: false, pr: 1.0, samples: count };
  }
  return {
    ready: true,
    pr: clamp(obsSum / predSum, TRAILING_PR_BOUNDS[0], TRAILING_PR_BOUNDS[1]),
    samples: count,
  };
}

// =========================================================================
// 5. Evaluation B — PV AC Forecasting metrics (with monthly bias + clipping)
// =========================================================================
function computeClippingMetrics(actuals, preds, thresholdKw) {
  let tp = 0, fp = 0, fn = 0;
  let biasSum = 0;
  for (let i = 0; i < actuals.length; i += 1) {
    const a = actuals[i] > thresholdKw;
    const p = preds[i] > thresholdKw;
    if (a) {
      biasSum += preds[i] - actuals[i];
      if (p) tp += 1;
      else fn += 1;
    } else if (p) {
      fp += 1;
    }
  }
  const actualCount = tp + fn;
  const predCount = tp + fp;
  const precision = predCount > 0 ? tp / predCount : null;
  const recall = actualCount > 0 ? tp / actualCount : null;
  const f1 = precision !== null && recall !== null && precision + recall > 0
    ? (2 * precision * recall) / (precision + recall)
    : null;
  return {
    thresholdKw,
    actualCount,
    predictedCount: predCount,
    tp,
    fp,
    fn,
    precision: precision !== null ? round4(precision) : null,
    recall: recall !== null ? round4(recall) : null,
    f1: f1 !== null ? round4(f1) : null,
    biasOnActualEventHoursKw: actualCount > 0 ? round2(biasSum / actualCount) : null,
  };
}

function summarizeAcForecast(preds, baselineRmse, excludedInfo = {}) {
  const actuals = realizedSteps.map((s) => s.genKw);
  const m = computeForecastMetrics(actuals, preds, SITE_CONFIG.dcCapacityKw, baselineRmse);
  const monthly = {};
  for (let i = 0; i < realizedSteps.length; i += 1) {
    const ym = realizedSteps[i].ts.slice(0, 7);
    if (!monthly[ym]) monthly[ym] = [];
    monthly[ym].push([preds[i], actuals[i]]);
  }
  return {
    samples: actuals.length,
    ...m,
    monthlyBiasKw: Object.fromEntries(
      Object.entries(monthly).sort().map(([ym, pairs]) => [ym, computeErrStats(pairs)])
    ),
    clipping500Kw: computeClippingMetrics(actuals, preds, 500),
    clipping600Kw: computeClippingMetrics(actuals, preds, 600),
    ...excludedInfo,
  };
}

// =========================================================================
// 6. Execute Stage 2B experiments
// =========================================================================
const histTrained = trainHistoryRidge();
const oracleTrained = trainOracleRidge();

// Common baselines across all 1,154 contiguous hours
const naivePreds = realizedSteps.map((s) => pvByMs.get(s.tsMs - 24 * HOUR_MS)?.powerKw ?? 0);
const baseMetrics = computeForecastMetrics(realizedSteps.map((s) => s.genKw), naivePreds, SITE_CONFIG.dcCapacityKw, null);
const histPreds = realizedSteps.map((s) => {
  const lag24 = pvByMs.get(s.tsMs - 24 * HOUR_MS)?.powerKw ?? 0;
  const lag168 = pvByMs.get(s.tsMs - 168 * HOUR_MS)?.powerKw ?? lag24;
  const ma24 = meanOfValidWindow(pvByMs, s.tsMs - 24 * HOUR_MS, 24, 20) ?? lag24;
  return clampSolar(histTrained.model.predict([lag24, lag168, ma24, ...calendarFeatures(s.tsMs)]), s.tsMs);
});

// Transposition Evaluation A (both common pre-test+test window and exact 1,154h test window)
const transpositionResults = {};
for (const modelName of MODELS) {
  transpositionResults[modelName] = {
    fullCommonWindow: evaluateTransposition(modelName, COMMON_START_MS, TEST_END_MS, 'full_common_2024_03_07_to_2024_11_02'),
    heldOutTestWindow: evaluateTransposition(modelName, TEST_START_MS, TEST_END_MS, 'held_out_test_2024_09_15_to_2024_11_02'),
  };
}

// Train raw-GHI NWP Ridge (exact Phase 6C-r1 baseline)
const rawGhiTrained = Object.fromEntries(MODELS.map((m) => [m, trainRawGhiNwpRidge(m)]));

// Build forecast evaluations across ALL 3 AC ceiling scenarios
const acCeilingEvaluations = {};
const primaryScenarioId = 'B_train_calibrated_ceiling';
const primaryModelsState = {}; // Keep trained state + physics cache for Track A MILP dispatch

for (const [scenId, scen] of Object.entries(AC_CEILINGS)) {
  const acCeilingKw = scen.acCeilingKw;
  const byModel = {};

  for (const modelName of MODELS) {
    const derateHdFaiman = fitTrainingOnlyDerate(modelName, { poaModel: 'hay_davies', tempModel: 'faiman', acCeilingKw });
    const derateIsoFaiman = fitTrainingOnlyDerate(modelName, { poaModel: 'isotropic', tempModel: 'faiman', acCeilingKw });
    const derateHdNoct = fitTrainingOnlyDerate(modelName, { poaModel: 'hay_davies', tempModel: 'noct', acCeilingKw });

    const ridgePhys = trainPhysicsPoaRidge(modelName, { systemDerate: derateHdFaiman.systemDerate, acCeilingKw, poaModel: 'hay_davies', tempModel: 'faiman' });

    // Precompute causal physics predictions strictly for trailing-PR lookback & test evaluation
    const physCache = new Map();
    const earliestLookback = TEST_START_MS - (TRAILING_PR_WINDOW_HOURS + 48) * HOUR_MS;
    for (let tsMs = earliestLookback; tsMs <= TEST_END_MS; tsMs += HOUR_MS) {
      physCache.set(tsMs, predictPhysicsAc(tsMs, modelName, { systemDerate: derateHdFaiman.systemDerate, acCeilingKw, poaModel: 'hay_davies', tempModel: 'faiman' }));
    }

    let rawFallback = 0;
    const rawGhiPreds = realizedSteps.map((s) => {
      const lag24 = pvByMs.get(s.tsMs - 24 * HOUR_MS)?.powerKw ?? 0;
      const lag168 = pvByMs.get(s.tsMs - 168 * HOUR_MS)?.powerKw ?? lag24;
      const ma24 = meanOfValidWindow(pvByMs, s.tsMs - 24 * HOUR_MS, 24, 20) ?? lag24;
      const nwp = nwp6aByModel[modelName].get(s.tsMs);
      if (!hasValidLegacy6aNwp(nwp)) { rawFallback += 1; return lag24; }
      return clampSolar(rawGhiTrained[modelName].model.predict([
        nwp.ghiInstantWm2, nwp.ghiWm2, nwp.dniWm2, nwp.dhiWm2,
        nwp.ambientTempC, nwp.cloudCoverPct, nwp.windSpeed10mMs,
        nwp.ghiInstantWm2 * nwp.ambientTempC * 0.01,
        lag24, lag168, ma24, ...calendarFeatures(s.tsMs),
      ]), s.tsMs);
    });

    let hdFallback = 0, isoFallback = 0, noctFallback = 0, ridgeFallback = 0, prWarmupFallback = 0;
    const prValuesUsed = [];

    const physHdPreds = realizedSteps.map((s) => {
      const p = physCache.get(s.tsMs);
      if (!p?.valid) { hdFallback += 1; return pvByMs.get(s.tsMs - 24 * HOUR_MS)?.powerKw ?? 0; }
      return p.acPowerKw;
    });

    const physIsoPreds = realizedSteps.map((s) => {
      const p = predictPhysicsAc(s.tsMs, modelName, { systemDerate: derateIsoFaiman.systemDerate, acCeilingKw, poaModel: 'isotropic', tempModel: 'faiman' });
      if (!p.valid) { isoFallback += 1; return pvByMs.get(s.tsMs - 24 * HOUR_MS)?.powerKw ?? 0; }
      return p.acPowerKw;
    });

    const physNoctPreds = realizedSteps.map((s) => {
      const p = predictPhysicsAc(s.tsMs, modelName, { systemDerate: derateHdNoct.systemDerate, acCeilingKw, poaModel: 'hay_davies', tempModel: 'noct' });
      if (!p.valid) { noctFallback += 1; return pvByMs.get(s.tsMs - 24 * HOUR_MS)?.powerKw ?? 0; }
      return p.acPowerKw;
    });

    const physRidgePreds = realizedSteps.map((s) => {
      const lag24 = pvByMs.get(s.tsMs - 24 * HOUR_MS)?.powerKw ?? 0;
      const lag168 = pvByMs.get(s.tsMs - 168 * HOUR_MS)?.powerKw ?? lag24;
      const ma24 = meanOfValidWindow(pvByMs, s.tsMs - 24 * HOUR_MS, 24, 20) ?? lag24;
      const p = physCache.get(s.tsMs);
      if (!p?.valid) { ridgeFallback += 1; return lag24; }
      return clampSolar(ridgePhys.model.predict([
        p.acPowerKw, p.poaTotalWm2, p.cellTempC, p.poaTotalWm2 * p.cellTempC * 0.01,
        p.nwp.cloudCoverPct, p.nwp.windSpeed10mMs, lag24, lag168, ma24, ...calendarFeatures(s.tsMs),
      ]), s.tsMs, acCeilingKw);
    });

    const physPrPreds = realizedSteps.map((s) => {
      const p = physCache.get(s.tsMs);
      if (!p?.valid) return pvByMs.get(s.tsMs - 24 * HOUR_MS)?.powerKw ?? 0;
      // 24h day-ahead origin for fair comparison with all other 24h strategies
      const prInfo = computeCausalTrailingPr(s.tsMs - 24 * HOUR_MS, modelName, physCache);
      if (!prInfo.ready) prWarmupFallback += 1;
      else prValuesUsed.push(prInfo.pr);
      return clamp(p.acPowerKw * prInfo.pr, 0, acCeilingKw);
    });

    // Oracle diagnostic on exact same 1,154h timeline (falls back to 0 only when obs POA missing — explicitly counted!)
    let oracleObsPoaMissing = 0;
    const oraclePreds = realizedSteps.map((s) => {
      const pv = pvByMs.get(s.tsMs);
      const lag24 = pvByMs.get(s.tsMs - 24 * HOUR_MS)?.powerKw ?? 0;
      if (!pv.hasIrradiance || !Number.isFinite(pv.poaWm2) || !Number.isFinite(pv.ambientTempC)) {
        oracleObsPoaMissing += 1;
        // Astronomical night check: missing night POA is genuinely 0 solar
        return computeSolarElevationDeg(s.tsMs, SITE_CONFIG.latitude, SITE_CONFIG.longitude) < NIGHT_THRESHOLD_DEG ? 0 : lag24;
      }
      const lag168 = pvByMs.get(s.tsMs - 168 * HOUR_MS)?.powerKw ?? lag24;
      const ma24 = meanOfValidWindow(pvByMs, s.tsMs - 24 * HOUR_MS, 24, 20) ?? lag24;
      return clampSolar(oracleTrained.model.predict([
        pv.poaWm2, pv.poaWm2 * pv.ambientTempC * 0.01, pv.ambientTempC,
        lag24, lag168, ma24, ...calendarFeatures(s.tsMs),
      ]), s.tsMs);
    });

    byModel[modelName] = {
      trainingCalibrated: {
        derateHayDaviesFaiman: derateHdFaiman,
        derateIsotropicFaiman: derateIsoFaiman,
        derateHayDaviesNoct: derateHdNoct,
        rawGhiRidgeTrainSamples: rawGhiTrained[modelName].trainSamples,
        physicsPoaRidgeTrainSamples: ridgePhys.trainSamples,
      },
      strategies: {
        raw_ghi_nwp_ridge_24h: summarizeAcForecast(rawGhiPreds, baseMetrics.rmse, { incompleteInputFallbacks: rawFallback }),
        physics_poa_hay_davies: summarizeAcForecast(physHdPreds, baseMetrics.rmse, { incompleteInputFallbacks: hdFallback, tempModel: 'faiman_2008_estimated' }),
        physics_poa_isotropic_ablation: summarizeAcForecast(physIsoPreds, baseMetrics.rmse, { incompleteInputFallbacks: isoFallback, tempModel: 'faiman_2008_estimated' }),
        physics_poa_noct_ablation: summarizeAcForecast(physNoctPreds, baseMetrics.rmse, { incompleteInputFallbacks: noctFallback, tempModel: 'noct_estimated' }),
        physics_poa_ridge_bias_corrected: summarizeAcForecast(physRidgePreds, baseMetrics.rmse, { incompleteInputFallbacks: ridgeFallback }),
        physics_poa_trailing_pr: summarizeAcForecast(physPrPreds, baseMetrics.rmse, {
          insufficientHistoryFallbackHours: prWarmupFallback,
          trailingPrWindowHours: TRAILING_PR_WINDOW_HOURS,
          trailingPrMinSamples: TRAILING_PR_MIN_SAMPLES,
          trailingPrBounds: TRAILING_PR_BOUNDS,
          meanPrUsed: prValuesUsed.length ? round4(prValuesUsed.reduce((a, b) => a + b, 0) / prValuesUsed.length) : null,
          minPrUsed: prValuesUsed.length ? round4(Math.min(...prValuesUsed)) : null,
          maxPrUsed: prValuesUsed.length ? round4(Math.max(...prValuesUsed)) : null,
        }),
        oracle_perfect_weather_diagnostic: summarizeAcForecast(oraclePreds, baseMetrics.rmse, {
          isOracleDiagnostic: true,
          warning: 'NON-OPERATIONAL ORACLE DIAGNOSTIC — uses observed target-hour POA and ambient temperature.',
          obsPoaMissingHoursInTest: oracleObsPoaMissing,
        }),
      },
    };

    if (scenId === primaryScenarioId) {
      primaryModelsState[modelName] = {
        derateHdFaiman: derateHdFaiman.systemDerate,
        ridgePhys: ridgePhys.model,
        physCache,
        acCeilingKw,
      };
    }
  }

  acCeilingEvaluations[scenId] = {
    ...scen,
    models: byModel,
  };
}

// =========================================================================
// 7. Track A MILP Dispatch Validation (exact Phase 6C-r1 conditions!)
// =========================================================================
const BESS_PARAMS = {
  capacityKwh: 1000,
  maxChargeKw: 250,
  maxDischargeKw: 250,
  minSocPct: 15,
  maxSocPct: 95,
  initialSocPct: 50,
  roundTripEfficiencyPct: 90,
  maxGridImportKw: 300,
  maxGridExportKw: 500, // Strictly separate from inverter AC ceiling!
  degradationCostPerKwh: 0.015,
  curtailmentPenaltyPerKwh: 0.01,
  demandChargePerKwMonth: 0,
  terminalSocTargetPct: 50,
  enforceNoSimultaneous: true,
};

let baseExportKwh = 0, baseCurtKwh = 0, baseExportRev = 0, baseCurtPen = 0;
for (const s of realizedSteps) {
  const exp = Math.min(s.genKw, BESS_PARAMS.maxGridExportKw);
  const curt = Math.max(0, s.genKw - exp);
  baseExportKwh += exp;
  baseCurtKwh += curt;
  baseExportRev += exp * s.exportRate;
  baseCurtPen += curt * BESS_PARAMS.curtailmentPenaltyPerKwh;
}
const baseNetValue = baseExportRev - baseCurtPen;

const causalAudit = {
  totalHorizonEntriesChecked: 0,
  causalViolations: 0,
  outOfHorizonEntries: 0,
  duplicateTargets: 0,
  fallbacksByStrategy: {},
};

function makeCausalProvider({ strategyKey, mode, modelName = null }) {
  const state = modelName ? primaryModelsState[modelName] : null;
  let fallbacks = 0;
  let prevOriginMs = null;

  return (t, h) => {
    const originMs = realizedSteps[t].tsMs;
    if (prevOriginMs !== null) {
      assert.equal(originMs - prevOriginMs, HOUR_MS, `Replay origin did not advance 1h at t=${t}`);
    }
    prevOriginMs = originMs;

    // Causal trailing PR computed strictly once at decision originMs using ONLY tau < originMs!
    const originPrInfo = mode === 'phys_pr'
      ? computeCausalTrailingPr(originMs, modelName, state.physCache)
      : null;

    const out = [];
    const seen = new Set();
    for (let k = 0; k < h; k += 1) {
      const targetMs = originMs + k * HOUR_MS;
      const targetIso = new Date(targetMs).toISOString();
      if (targetMs < originMs || targetMs - originMs > 23 * HOUR_MS) {
        causalAudit.outOfHorizonEntries += 1;
        throw new Error(`Horizon violation: ${targetIso}`);
      }
      if (seen.has(targetMs)) {
        causalAudit.duplicateTargets += 1;
        throw new Error(`Duplicate target: ${targetIso}`);
      }
      seen.add(targetMs);
      const stepRow = realizedSteps[t + k];
      assert.equal(stepRow.tsMs, targetMs);

      const lag24Ms = targetMs - 24 * HOUR_MS;
      const lag168Ms = targetMs - 168 * HOUR_MS;
      assert.ok(lag24Ms <= originMs && lag168Ms <= originMs);
      const lag24 = pvByMs.get(lag24Ms)?.powerKw ?? 0;
      const lag168 = pvByMs.get(lag168Ms)?.powerKw ?? lag24;
      const ma24 = meanOfValidWindow(pvByMs, lag24Ms, 24, 20) ?? lag24;

      let predKw = lag24;
      if (mode === 'history_only') {
        predKw = clampSolar(histTrained.model.predict([lag24, lag168, ma24, ...calendarFeatures(targetMs)]), targetMs);
      } else if (mode === 'raw_ghi') {
        const nwp = nwp6aByModel[modelName].get(targetMs);
        if (hasValidLegacy6aNwp(nwp) && nwp.issuedMs <= originMs) {
          predKw = clampSolar(rawGhiTrained[modelName].model.predict([
            nwp.ghiInstantWm2, nwp.ghiWm2, nwp.dniWm2, nwp.dhiWm2,
            nwp.ambientTempC, nwp.cloudCoverPct, nwp.windSpeed10mMs,
            nwp.ghiInstantWm2 * nwp.ambientTempC * 0.01,
            lag24, lag168, ma24, ...calendarFeatures(targetMs),
          ]), targetMs);
        } else {
          if (nwp && nwp.issuedMs > originMs) {
            causalAudit.causalViolations += 1;
            throw new Error(`Causal violation raw_ghi ${modelName}`);
          }
          fallbacks += 1;
        }
      } else if (mode === 'phys_hd' || mode === 'phys_ridge' || mode === 'phys_pr') {
        const p = state.physCache.get(targetMs);
        if (p?.valid && p.issuedMs <= originMs) {
          assert.equal(p.nwp.siteId, SITE_CONFIG.siteId);
          assert.equal(p.nwp.model, modelName);
          if (mode === 'phys_hd') {
            predKw = p.acPowerKw;
          } else if (mode === 'phys_pr') {
            predKw = clamp(p.acPowerKw * originPrInfo.pr, 0, state.acCeilingKw);
          } else {
            predKw = clampSolar(state.ridgePhys.predict([
              p.acPowerKw, p.poaTotalWm2, p.cellTempC, p.poaTotalWm2 * p.cellTempC * 0.01,
              p.nwp.cloudCoverPct, p.nwp.windSpeed10mMs, lag24, lag168, ma24, ...calendarFeatures(targetMs),
            ]), targetMs, state.acCeilingKw);
          }
        } else {
          if (p && p.issuedMs > originMs) {
            causalAudit.causalViolations += 1;
            throw new Error(`Causal violation ${mode} ${modelName}`);
          }
          fallbacks += 1;
        }
      }

      causalAudit.totalHorizonEntriesChecked += 1;
      out.push({ ts: targetIso, genKw: predKw, loadKw: 0, importRate: stepRow.importRate, exportRate: stepRow.exportRate });
    }
    causalAudit.fallbacksByStrategy[strategyKey] = fallbacks;
    return out;
  };
}

async function runDispatchStrategy({ id, label, mode, modelName = null, isOracleDiagnostic = false }) {
  const res = isOracleDiagnostic
    ? await solveDispatchHorizon({ steps: realizedSteps, ...BESS_PARAMS, demandChargeWeight: 0 })
    : await runRollingHorizonDispatch({
        realizedSteps,
        forecastProvider: makeCausalProvider({ strategyKey: id, mode, modelName }),
        horizonHours: 24,
        ...BESS_PARAMS,
        reserveEnergyKwh: 0,
      });

  const netValue = -res.costs.totalOperatingCost;
  return {
    strategyId: id,
    label,
    model: modelName,
    isOracleDiagnostic,
    acCeilingScenarioUsed: isOracleDiagnostic ? 'none_oracle_realized' : primaryScenarioId,
    netValueUsd: round2(netValue),
    gainVsNoStorageUsd: round2(netValue - baseNetValue),
    exportRevenueUsd: round2(res.costs.exportRevenue),
    importEnergyCostUsd: round2(res.costs.importEnergyCost),
    degradationCostUsd: round2(res.costs.degradationCost),
    curtailmentPenaltyUsd: round2(res.costs.curtailmentPenaltyCost),
    gridExportKwh: round2(res.totals.gridExportKwh),
    curtailmentKwh: round2(res.totals.curtailmentKwh),
    curtailmentAvoidedKwh: round2(baseCurtKwh - res.totals.curtailmentKwh),
    batteryThroughputKwh: round2(res.totals.batteryThroughputKwh),
    equivalentFullCycles: round2(res.totals.equivalentFullCycles),
    endSocPct: res.terminal.endSocPct,
    terminalDeltaKwh: res.terminal.energyDeltaKwh,
    constraintViolations: isOracleDiagnostic ? (res.validation.valid ? 0 : res.validation.errors.length) : res.validationViolations,
    solverFailures: isOracleDiagnostic ? 0 : res.solverFailures,
    valid: isOracleDiagnostic ? res.validation.valid : (res.validationViolations === 0 && res.solverFailures === 0 && res.realizedLimitsRespected),
  };
}

const dispatchStrategies = [];
dispatchStrategies.push(await runDispatchStrategy({ id: 'seasonal_naive_24h', label: 'Seasonal-Naive 24h + MILP', mode: 'seasonal_naive' }));
dispatchStrategies.push(await runDispatchStrategy({ id: 'history_only_ridge_24h', label: 'History-Only Direct 24h Ridge + MILP', mode: 'history_only' }));
for (const m of MODELS) {
  dispatchStrategies.push(await runDispatchStrategy({ id: `raw_ghi_ridge_${m}`, label: `Raw-GHI NWP Ridge (${m}) + MILP`, mode: 'raw_ghi', modelName: m }));
  dispatchStrategies.push(await runDispatchStrategy({ id: `physics_poa_hd_${m}`, label: `Physics POA Hay-Davies (${m}) + MILP`, mode: 'phys_hd', modelName: m }));
  dispatchStrategies.push(await runDispatchStrategy({ id: `physics_poa_ridge_${m}`, label: `Physics POA + Ridge Bias-Corr (${m}) + MILP`, mode: 'phys_ridge', modelName: m }));
  dispatchStrategies.push(await runDispatchStrategy({ id: `physics_poa_trailing_pr_${m}`, label: `Physics POA + Causal Trailing PR (${m}) + MILP`, mode: 'phys_pr', modelName: m }));
}
dispatchStrategies.push(await runDispatchStrategy({ id: 'oracle_perfect_foresight_milp', label: 'Perfect-Foresight Oracle MILP (NOT Operational)', mode: 'oracle', isOracleDiagnostic: true }));

const sNaive = dispatchStrategies.find((s) => s.strategyId === 'seasonal_naive_24h');
const sOracle = dispatchStrategies.find((s) => s.strategyId === 'oracle_perfect_foresight_milp');
const oracleHeadroom = sOracle.netValueUsd - sNaive.netValueUsd;
const dispatchWithShare = dispatchStrategies.map((s) => ({
  ...s,
  deltaVsNaiveUsd: round2(s.netValueUsd - sNaive.netValueUsd),
  valueCapturedVsNaivePct: oracleHeadroom > 0.01 ? round2(((s.netValueUsd - sNaive.netValueUsd) / oracleHeadroom) * 100) : null,
}));

// Check exact parity with Phase 6C-r1 baseline JSON (read-only!)
const p6c = JSON.parse(fs.readFileSync(path.resolve('data/benchmarks/phase6c_nwp_dispatch_results.json'), 'utf8'));
const p6cNaive = p6c.strategies.find((s) => s.strategyId === 'rolling_seasonal_naive_24h');
const p6cOracle = p6c.strategies.find((s) => s.strategyId === 'oracle_perfect_foresight_milp');
const parityCheck = {
  phase6cNaiveNetUsd: p6cNaive.netValueUsd,
  phase6dNaiveNetUsd: sNaive.netValueUsd,
  naiveDiffUsd: round4(sNaive.netValueUsd - p6cNaive.netValueUsd),
  phase6cOracleNetUsd: p6cOracle.netValueUsd,
  phase6dOracleNetUsd: sOracle.netValueUsd,
  oracleDiffUsd: round4(sOracle.netValueUsd - p6cOracle.netValueUsd),
};
assert.equal(parityCheck.naiveDiffUsd, 0, 'Phase 6C-r1 seasonal-naive parity failed!');
assert.equal(parityCheck.oracleDiffUsd, 0, 'Phase 6C-r1 oracle parity failed!');

// =========================================================================
// 8. Save reproducible JSON results
// =========================================================================
const output = {
  schemaVersion: '1.0.0',
  phase: '6D-Stage2B',
  generatedAt: new Date().toISOString(),
  projectIdentity: 'Integration of AI and IoT for Smart Renewable Energy Management',
  site: {
    datasetName: 'NREL PVDAQ 2023 Solar Data Prize (System 2107, 2024 Slice)',
    doi: '10.25984/1846021',
    license: 'CC-BY-4.0',
    ...SITE_CONFIG,
    inverterMetadataNote: '2107_system_metadata.json lists 24 x ABB TRIO-27.6-TL-OUTD-S1B string inverters (662.4 kW nominal AC). Per-inverter CSVs are NOT present in data/raw/pvdaq_2107/; only aggregate 15-min revenue meter readings are available.',
  },
  weatherProvenance: {
    phase6aSource: 'data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv (untouched; ghi_instant_wm2, temp, cloud, wind, and hour-ending dni/dhi)',
    phase6dInstantSource: 'data/benchmarks/pvdaq_2107_2024_nwp_phase6d_instant.csv (Open-Meteo Previous Runs *_instant_previous_day1, tilt=25, azimuth=0=South)',
    gtiCrossCheckRole: 'Independent cross-check ONLY — never fed into transposeToPoa() or any AC forecasting model.',
    license: 'CC-BY-4.0 (Open-Meteo free tier is non-commercial)',
  },
  timelineAndSplits: {
    commonStartUtc: new Date(COMMON_START_MS).toISOString(),
    trainCutoffUtc: new Date(trainCutoffMs).toISOString(),
    validationFromUtc: new Date(valTimes[0]).toISOString(),
    validationToUtc: new Date(valTimes[valTimes.length - 1]).toISOString(),
    testFromUtc: realizedSteps[0].ts,
    testToUtc: realizedSteps[realizedSteps.length - 1].ts,
    testHours: realizedSteps.length,
    gapCount: 0,
    auxPoaPresentInTest: poaPresentCount,
    auxPoaMissingInTestPreserved: poaMissingCount,
    historyRidgeTrainSamples: histTrained.trainSamples,
    oracleRidgeTrainSamples: oracleTrained.trainSamples,
    phase6cParityCheck: parityCheck,
  },
  acCeilingScenarios: Object.fromEntries(
    Object.entries(AC_CEILINGS).map(([k, v]) => [k, v])
  ),
  evaluationA_irradianceTransposition: transpositionResults,
  evaluationB_pvAcForecasting: {
    baselines: {
      seasonal_naive_24h: summarizeAcForecast(naivePreds, null),
      history_only_ridge_24h: summarizeAcForecast(histPreds, baseMetrics.rmse),
    },
    acCeilingSensitivity: acCeilingEvaluations,
  },
  dispatchValidationTrackA: {
    acCeilingScenarioUsed: primaryScenarioId,
    exportCapKwSeparateFromInverterCeiling: BESS_PARAMS.maxGridExportKw,
    batteryParams: BESS_PARAMS,
    baselineNoStorage: {
      loadKw: 0,
      gridExportKwh: round2(baseExportKwh),
      curtailmentKwh: round2(baseCurtKwh),
      exportRevenueUsd: round2(baseExportRev),
      curtailmentPenaltyUsd: round2(baseCurtPen),
      netValueUsd: round2(baseNetValue),
    },
    hardCausalAssertions: causalAudit,
    strategies: dispatchWithShare,
  },
};

const outPath = path.resolve('data/benchmarks/phase6d_solar_physics_results.json');
fs.writeFileSync(outPath, JSON.stringify(output, null, 2));

console.log('=== STAGE 2B BENCHMARK COMPLETE ===');
console.log('Saved:', outPath);
console.log('Parity vs Phase 6C-r1:', JSON.stringify(parityCheck));
console.log('Train-calibrated AC ceiling:', JSON.stringify(AC_CEILINGS.B_train_calibrated_ceiling));
console.log('Causal assertions:', JSON.stringify(causalAudit));

console.log('\n--- Evaluation A: Irradiance Transposition (Held-Out Test Sep-Nov 2024) ---');
for (const m of MODELS) {
  const t = transpositionResults[m].heldOutTestWindow;
  console.log(m, JSON.stringify({
    n: t.coverage.evaluatedDaylightHours,
    raw: t.metricsVsMeasuredPoa.rawGhiInstant,
    iso: t.metricsVsMeasuredPoa.poaIsotropicInstant,
    hd: t.metricsVsMeasuredPoa.poaHayDaviesInstant,
    hdMean6a: t.metricsVsMeasuredPoa.poaHayDaviesPhase6aMeanSensitivity,
    gtiCheck: t.metricsVsMeasuredPoa.openMeteoGtiInstantCrossCheck,
    hdVsGti: t.independentCheckHayDaviesVsOpenMeteoGti,
  }));
}

console.log('\n--- Evaluation B: AC Forecasting (Scenario B: Train-Calibrated Ceiling) ---');
const b = output.evaluationB_pvAcForecasting;
console.log('seasonal_naive_24h:', { rmse: b.baselines.seasonal_naive_24h.rmse, mae: b.baselines.seasonal_naive_24h.mae, bias: b.baselines.seasonal_naive_24h.bias, clip500: b.baselines.seasonal_naive_24h.clipping500Kw });
console.log('history_only_ridge_24h:', { rmse: b.baselines.history_only_ridge_24h.rmse, mae: b.baselines.history_only_ridge_24h.mae, bias: b.baselines.history_only_ridge_24h.bias, clip500: b.baselines.history_only_ridge_24h.clipping500Kw });
for (const m of MODELS) {
  console.log(`\nModel: ${m} (derate=${acCeilingEvaluations[primaryScenarioId].models[m].trainingCalibrated.derateHayDaviesFaiman.systemDerate})`);
  for (const [k, v] of Object.entries(acCeilingEvaluations[primaryScenarioId].models[m].strategies)) {
    console.log(`  ${k}: rmse=${v.rmse} mae=${v.mae} r2=${v.r2} skill=${v.skillScore} bias=${v.bias} clip500_p=${v.clipping500Kw.precision} r=${v.clipping500Kw.recall} f1=${v.clipping500Kw.f1} clipBias=${v.clipping500Kw.biasOnActualEventHoursKw}`);
  }
}

console.log('\n--- Track A MILP Dispatch Validation ---');
for (const s of dispatchWithShare) {
  console.log(`  ${s.strategyId.padEnd(42)} net=$${String(s.netValueUsd).padStart(8)} dNaive=$${String(s.deltaVsNaiveUsd).padStart(7)} cap=${String(s.valueCapturedVsNaivePct).padStart(6)}% curtAvoid=${String(s.curtailmentAvoidedKwh).padStart(7)}kWh endSoc=${s.endSocPct}% viol=${s.constraintViolations} valid=${s.valid}`);
}
