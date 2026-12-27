import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clamp, round } from '../backend/src/services/physics.js';
import { computeForecastMetrics, fitRidgeRegression } from '../backend/src/services/forecasting.js';
import { computeSolarElevationDeg } from '../backend/src/services/benchmarkForecast.js';
import { runRollingHorizonDispatch, solveDispatchHorizon } from '../backend/src/services/lpOptimizer.js';

const HOUR_MS = 3_600_000;
const SITE_COORDS = { latitude: 38.996306, longitude: -122.134111 };
const RATED_KW = 893;
const NIGHT_THRESHOLD_DEG = -2.0;

// Controlled common window (all 3 NWP models overlap from 2024-03-07T00:00Z onward)
const COMMON_START_MS = Date.parse('2024-03-07T00:00:00Z');
const TEST_START_MS = Date.parse('2024-09-15T05:00:00Z');
const TEST_END_MS = Date.parse('2024-11-02T06:00:00Z');
const EXPECTED_TEST_HOURS = 1154;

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

const round2 = (x) => Math.round(x * 100) / 100;
const round4 = (x) => Math.round(x * 10000) / 10000;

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

function clampSolar(rawPred, targetMs) {
  if (computeSolarElevationDeg(targetMs, SITE_COORDS.latitude, SITE_COORDS.longitude) < NIGHT_THRESHOLD_DEG) {
    return 0;
  }
  return clamp(rawPred, 0, RATED_KW * 1.1);
}

// Illustrative California-style ToU solar+BESS export tariff (USD/kWh) — NOT an actual utility PPA
// Local time at Arbuckle, CA during Sep-Nov 2024 is PDT (UTC-7)
function getCaExportTariffUsd(tsIso) {
  const d = new Date(tsIso);
  const localHour = (d.getUTCHours() - 7 + 24) % 24;
  if (localHour >= 16 && localHour < 21) return 0.18;
  if (localHour >= 21) return 0.08;
  return 0.04;
}

// 1. Load complete PVDAQ 2107 meter observations separately from auxiliary POA irradiance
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
  });
}

// 2. Load archived NWP forecasts strictly separated by model
const nwpByModel = {
  gfs_seamless: new Map(),
  icon_seamless: new Map(),
  ecmwf_ifs025: new Map(),
};
for (const r of loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv'))) {
  const m = nwpByModel[r.model];
  if (!m) continue;
  const issuedMs = Date.parse(r.issued_at);
  const validMs = Date.parse(r.valid_at);
  assert.ok(Number.isFinite(issuedMs) && Number.isFinite(validMs) && issuedMs < validMs, `Invalid NWP timestamp for ${r.model}`);
  m.set(validMs, {
    siteId: r.site_id,
    model: r.model,
    source: r.source,
    issuedMs,
    validMs,
    leadHours: toOptNum(r.lead_hours),
    ghiWm2: toOptNum(r.ghi_wm2),
    ghiInstantWm2: toOptNum(r.ghi_instant_wm2),
    dniWm2: toOptNum(r.dni_wm2),
    dhiWm2: toOptNum(r.dhi_wm2),
    ambientTempC: toOptNum(r.ambient_temp_c),
    cloudCoverPct: toOptNum(r.cloud_cover_pct),
    windSpeed10mMs: toOptNum(r.wind_speed_10m_ms),
  });
}

// 3. Build STRICTLY CONTIGUOUS 1,154-hour UTC test timeline using COMPLETE meter data (never drop missing POA!)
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
    loadKw: 0, // PURE real-data solar+BESS: zero fabricated electrical load!
    importRate: round4(exportRate + 0.03),
    exportRate,
  });
}

// Hard assertion: contiguous 1,154h timeline with exact 1h spacing and zero duplicates
assert.equal(realizedSteps.length, EXPECTED_TEST_HOURS, `Expected ${EXPECTED_TEST_HOURS} contiguous hours`);
const seenRealized = new Set();
for (let i = 0; i < realizedSteps.length; i += 1) {
  const ms = realizedSteps[i].tsMs;
  assert.ok(!seenRealized.has(ms), `Duplicate realized timestamp at ${realizedSteps[i].ts}`);
  seenRealized.add(ms);
  if (i > 0) {
    assert.equal(ms - realizedSteps[i - 1].tsMs, HOUR_MS, `Non-contiguous step at index ${i}`);
  }
}

// 4. Train causal 24h-direct Ridge models strictly on PRE-TEST data (`targetMs < TEST_START_MS`)
//    Using chronological 60% train cutoff (purged: zero test-period observations ever touch training!)
const preTestTimes = [...pvByMs.keys()]
  .filter((ms) => ms >= COMMON_START_MS && ms < TEST_START_MS)
  .sort((a, b) => a - b);

function hasValidNwp(n) {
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

// Keep train period matching Phase 6A common window (first 60% of total pre-test+test hours -> ~2024-03-07..2024-07-17)
const commonCutoffMs = preTestTimes[Math.floor(preTestTimes.length * 0.75)];

function trainHistoryModel() {
  const xs = [];
  const ys = [];
  for (const targetMs of preTestTimes) {
    if (targetMs > commonCutoffMs) break;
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

function trainNwpModel(modelName) {
  const nwpMap = nwpByModel[modelName];
  const xs = [];
  const ys = [];
  for (const targetMs of preTestTimes) {
    if (targetMs > commonCutoffMs) break;
    const tRow = pvByMs.get(targetMs);
    const originMs = targetMs - 24 * HOUR_MS;
    const oRow = pvByMs.get(originMs);
    const b168 = pvByMs.get(targetMs - 168 * HOUR_MS);
    const ma24 = meanOfValidWindow(pvByMs, originMs, 24, 20);
    const nwp = nwpMap.get(targetMs);
    if (!tRow?.isComplete || !oRow?.isComplete || !b168?.isComplete || ma24 === null || !hasValidNwp(nwp)) continue;
    assert.ok(nwp.issuedMs <= originMs, `Non-causal training NWP at ${new Date(targetMs).toISOString()}`);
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

const histTrained = trainHistoryModel();
const gfsTrained = trainNwpModel('gfs_seamless');
const iconTrained = trainNwpModel('icon_seamless');
const ecmwfTrained = trainNwpModel('ecmwf_ifs025');

// 5. Explicit timestamp-based causal forecast provider with HARD runtime assertions
const causalAudit = {
  totalHorizonEntriesChecked: 0,
  causalViolations: 0,
  outOfHorizonEntries: 0,
  duplicateTargets: 0,
  nwpFallbacksToNaive: {},
};

function makeTimestampedForecastProvider({ mode, nwpModelName = null, trained = null }) {
  const nwpMap = nwpModelName ? nwpByModel[nwpModelName] : null;
  let fallbackCount = 0;
  let prevOriginMs = null;

  const provider = (t, h) => {
    const originMs = realizedSteps[t].tsMs;
    // Assertion 5: every consecutive replay decision advances exactly 1 UTC hour
    if (prevOriginMs !== null) {
      assert.equal(originMs - prevOriginMs, HOUR_MS, `Replay origin did not advance exactly 1h at t=${t}`);
    }
    prevOriginMs = originMs;

    const out = [];
    const seenTargets = new Set();

    for (let k = 0; k < h; k += 1) {
      const targetMs = originMs + k * HOUR_MS; // EXPLICIT timestamp progression — NEVER sortedTest[t+k]!
      const targetIso = new Date(targetMs).toISOString();

      // Assertion 2: target inside [originMs, originMs + 23h]
      if (targetMs < originMs || targetMs - originMs > 23 * HOUR_MS) {
        causalAudit.outOfHorizonEntries += 1;
        throw new Error(`Horizon violation: target ${targetIso} outside 24h from ${new Date(originMs).toISOString()}`);
      }
      // Assertion 3: no duplicated target timestamps
      if (seenTargets.has(targetMs)) {
        causalAudit.duplicateTargets += 1;
        throw new Error(`Duplicate target timestamp ${targetIso}`);
      }
      seenTargets.add(targetMs);
      // Assertion 4: exact alignment with realized step table
      const stepRow = realizedSteps[t + k];
      assert.equal(stepRow.tsMs, targetMs, `Realized step timestamp mismatch at t=${t}, k=${k}`);

      // Strictly past lags (always <= originMs)
      const lag24Ms = targetMs - 24 * HOUR_MS;
      const lag168Ms = targetMs - 168 * HOUR_MS;
      assert.ok(lag24Ms <= originMs && lag168Ms <= originMs, 'Lag leaked future observation!');
      const lag24 = pvByMs.get(lag24Ms)?.powerKw ?? 0;
      const lag168 = pvByMs.get(lag168Ms)?.powerKw ?? lag24;
      const ma24 = meanOfValidWindow(pvByMs, lag24Ms, 24, 20) ?? lag24;

      let predKw = lag24; // default: causal 24h seasonal-naive
      if (mode === 'history_only') {
        predKw = clampSolar(trained.model.predict([lag24, lag168, ma24, ...calendarFeatures(targetMs)]), targetMs);
      } else if (mode === 'nwp') {
        const nwp = nwpMap.get(targetMs);
        if (hasValidNwp(nwp) && nwp.issuedMs <= originMs) {
          assert.equal(nwp.siteId, 'pvdaq_2107', 'Wrong NWP siteId!');
          assert.equal(nwp.model, nwpModelName, 'Wrong NWP model!');
          assert.equal(nwp.validMs, targetMs, 'NWP valid_at mismatch!');
          predKw = clampSolar(trained.model.predict([
            nwp.ghiInstantWm2, nwp.ghiWm2, nwp.dniWm2, nwp.dhiWm2,
            nwp.ambientTempC, nwp.cloudCoverPct, nwp.windSpeed10mMs,
            nwp.ghiInstantWm2 * nwp.ambientTempC * 0.01,
            lag24, lag168, ma24, ...calendarFeatures(targetMs),
          ]), targetMs);
        } else {
          // Assertion 1: never silently select a later/future-issued forecast!
          if (nwp && nwp.issuedMs > originMs) {
            causalAudit.causalViolations += 1;
            throw new Error(`Causal violation: NWP issued ${new Date(nwp.issuedMs).toISOString()} > origin ${new Date(originMs).toISOString()}`);
          }
          fallbackCount += 1;
        }
      }

      causalAudit.totalHorizonEntriesChecked += 1;
      out.push({
        ts: targetIso,
        genKw: predKw,
        loadKw: 0,
        importRate: stepRow.importRate,
        exportRate: stepRow.exportRate,
      });
    }

    if (nwpModelName) causalAudit.nwpFallbacksToNaive[nwpModelName] = fallbackCount;
    return out;
  };
  return provider;
}

// Compute 1-step-ahead / 24h forecast metrics on ALL 1,154 contiguous meter hours for transparent context
const actualAll = realizedSteps.map((s) => s.genKw);
function evalForecasterOnContiguous(mode, nwpModelName, trained) {
  const preds = realizedSteps.map((s) => {
    const targetMs = s.tsMs;
    const lag24Ms = targetMs - 24 * HOUR_MS;
    const lag24 = pvByMs.get(lag24Ms)?.powerKw ?? 0;
    if (mode === 'seasonal_naive') return lag24;
    const lag168 = pvByMs.get(targetMs - 168 * HOUR_MS)?.powerKw ?? lag24;
    const ma24 = meanOfValidWindow(pvByMs, lag24Ms, 24, 20) ?? lag24;
    if (mode === 'history_only') {
      return clampSolar(trained.model.predict([lag24, lag168, ma24, ...calendarFeatures(targetMs)]), targetMs);
    }
    const nwp = nwpByModel[nwpModelName].get(targetMs);
    return clampSolar(trained.model.predict([
      nwp.ghiInstantWm2, nwp.ghiWm2, nwp.dniWm2, nwp.dhiWm2,
      nwp.ambientTempC, nwp.cloudCoverPct, nwp.windSpeed10mMs,
      nwp.ghiInstantWm2 * nwp.ambientTempC * 0.01,
      lag24, lag168, ma24, ...calendarFeatures(targetMs),
    ]), targetMs);
  });
  const clipIdx = actualAll.map((y, i) => (y > 500 ? i : -1)).filter((i) => i >= 0);
  const clipBias = clipIdx.reduce((sum, i) => sum + (preds[i] - actualAll[i]), 0) / clipIdx.length;
  const clipRecall = clipIdx.filter((i) => preds[i] > 500).length;
  return { preds, clipHours: clipIdx.length, clipBiasKw: round2(clipBias), clipRecall };
}

const fNaive = evalForecasterOnContiguous('seasonal_naive', null, null);
const baseS24 = computeForecastMetrics(actualAll, fNaive.preds, RATED_KW, null);
const fHist = evalForecasterOnContiguous('history_only', null, histTrained);
const fGfs = evalForecasterOnContiguous('nwp', 'gfs_seamless', gfsTrained);
const fIcon = evalForecasterOnContiguous('nwp', 'icon_seamless', iconTrained);
const fEcmwf = evalForecasterOnContiguous('nwp', 'ecmwf_ifs025', ecmwfTrained);

// Realistic BESS paired with 893 kW DC farm array (interconnection export cap 500 kW)
const BESS_PARAMS = {
  capacityKwh: 1000,
  maxChargeKw: 250,
  maxDischargeKw: 250,
  minSocPct: 15,
  maxSocPct: 95,
  initialSocPct: 50,
  roundTripEfficiencyPct: 90,
  maxGridImportKw: 300,
  maxGridExportKw: 500,
  degradationCostPerKwh: 0.015,
  curtailmentPenaltyPerKwh: 0.01,
  demandChargePerKwMonth: 0,
  terminalSocTargetPct: 50,
  enforceNoSimultaneous: true,
};

// Baseline (no storage)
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

async function evalStrategy({ id, label, forecastBasis, isOracleDiagnostic, mode, nwpModelName = null, trained = null, reserveEnergyKwh = 0 }) {
  const res = isOracleDiagnostic
    ? await solveDispatchHorizon({ steps: realizedSteps, ...BESS_PARAMS, demandChargeWeight: 0 })
    : await runRollingHorizonDispatch({
        realizedSteps,
        forecastProvider: makeTimestampedForecastProvider({ mode, nwpModelName, trained }),
        horizonHours: 24,
        ...BESS_PARAMS,
        reserveEnergyKwh,
      });

  const netValue = -(res.costs.totalOperatingCost);
  return {
    strategyId: id,
    label,
    forecastBasis,
    isOracleDiagnostic,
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
    valid: isOracleDiagnostic ? res.validation.valid : (res.validationViolations === 0 && res.solverFailures === 0 && res.realizedLimitsRespected),
    solveMs: isOracleDiagnostic ? res.solveMs : res.meanSolveMsPerStep,
    solveMsUnit: isOracleDiagnostic ? 'total_ms' : 'mean_ms_per_step',
    reserveEnergyKwh,
  };
}

const sNaive = await evalStrategy({ id: 'rolling_seasonal_naive_24h', label: 'Rolling MILP + Causal 24h Seasonal-Naive', forecastBasis: 'causal_24h_seasonal_naive', isOracleDiagnostic: false, mode: 'seasonal_naive' });
const sHist = await evalStrategy({ id: 'rolling_history_only_ridge_24h', label: 'Rolling MILP + History-Only Direct 24h Ridge', forecastBasis: 'history_only_direct_24h_ridge', isOracleDiagnostic: false, mode: 'history_only', trained: histTrained });
const sGfs = await evalStrategy({ id: 'rolling_gfs_seamless_nwp_24h', label: 'Rolling MILP + Archived NWP (gfs_seamless) Ridge', forecastBasis: 'archived_nwp_gfs_seamless_24h_ridge', isOracleDiagnostic: false, mode: 'nwp', nwpModelName: 'gfs_seamless', trained: gfsTrained });
const sIcon = await evalStrategy({ id: 'rolling_icon_seamless_nwp_24h', label: 'Rolling MILP + Archived NWP (icon_seamless) Ridge', forecastBasis: 'archived_nwp_icon_seamless_24h_ridge', isOracleDiagnostic: false, mode: 'nwp', nwpModelName: 'icon_seamless', trained: iconTrained });
const sEcmwf = await evalStrategy({ id: 'rolling_ecmwf_ifs025_nwp_24h', label: 'Rolling MILP + Archived NWP (ecmwf_ifs025) Ridge', forecastBasis: 'archived_nwp_ecmwf_ifs025_24h_ridge', isOracleDiagnostic: false, mode: 'nwp', nwpModelName: 'ecmwf_ifs025', trained: ecmwfTrained });
const sEcmwfRes = await evalStrategy({ id: 'rolling_ecmwf_ifs025_reserve_100kwh', label: 'Rolling MILP + Archived NWP (ecmwf_ifs025) + 100 kWh Reserve', forecastBasis: 'archived_nwp_ecmwf_ifs025_plus_100kwh_reserve', isOracleDiagnostic: false, mode: 'nwp', nwpModelName: 'ecmwf_ifs025', trained: ecmwfTrained, reserveEnergyKwh: 100 });
const sOracle = await evalStrategy({ id: 'oracle_perfect_foresight_milp', label: 'Perfect-Foresight Oracle MILP (NOT Operational)', forecastBasis: 'perfect_foresight_oracle_diagnostic', isOracleDiagnostic: true, mode: 'oracle' });

const oracleHeadroom = sOracle.netValueUsd - sNaive.netValueUsd;
const strategies = [sNaive, sHist, sGfs, sIcon, sEcmwf, sEcmwfRes, sOracle].map((s) => ({
  ...s,
  forecastValueCapturedVsNaivePct: oracleHeadroom > 0.01
    ? round2(((s.netValueUsd - sNaive.netValueUsd) / oracleHeadroom) * 100)
    : null,
}));

const report = {
  schemaVersion: '2.0.0',
  phase: '6C-r1',
  supersedesCommit: '762752d',
  generatedAt: new Date().toISOString(),
  track: 'Track A — Pure Real-Data Solar + Battery (strictly contiguous 1,154h UTC timeline, zero invented load)',
  site: {
    datasetName: 'NREL PVDAQ 2023 Solar Data Prize (System 2107, 2024 Slice)',
    assetId: 'Farm Solar Array (System 2107)',
    location: 'Arbuckle, CA, USA (38.9963° N, -122.1341° W)',
    ratedCapacityKw: RATED_KW,
    doi: '10.25984/1846021',
    license: 'CC-BY-4.0',
    loadKwEverywhere: 0,
    noSyntheticLoadUsed: true,
  },
  timelineIntegrity: {
    strictlyContiguousHourlyUtc: true,
    testFrom: realizedSteps[0].ts,
    testTo: realizedSteps[realizedSteps.length - 1].ts,
    testHours: realizedSteps.length,
    gapCount: 0,
    duplicateTimestamps: 0,
    meterCompleteHoursInTest: realizedSteps.length,
    auxiliaryPoaPresentHours: poaPresentCount,
    auxiliaryPoaMissingHoursPreserved: poaMissingCount,
    hardCausalAssertions: causalAudit,
  },
  trainingPeriods: {
    commonStartUtc: new Date(COMMON_START_MS).toISOString(),
    trainCutoffUtc: new Date(commonCutoffMs).toISOString(),
    historyTrainSamples: histTrained.trainSamples,
    gfsTrainSamples: gfsTrained.trainSamples,
    iconTrainSamples: iconTrained.trainSamples,
    ecmwfTrainSamples: ecmwfTrained.trainSamples,
  },
  weatherProvenance: {
    provider: 'Open-Meteo Previous Runs API (previous_day1, nominal 24h lead)',
    models: ['gfs_seamless', 'icon_seamless', 'ecmwf_ifs025'],
    dataLicense: 'CC-BY-4.0',
    apiTerms: 'Non-commercial free tier; commercial use requires paid subscription or AGPLv3 self-host.',
  },
  economicAssumptions: {
    currency: 'USD',
    tariffType: 'Illustrative California duck-curve ToU export schedule (PDT): $0.04/kWh (00-16h), $0.18/kWh (16-21h), $0.08/kWh (21-24h). Demonstration assumption — NOT an actual utility PPA.',
    exportCapKw: BESS_PARAMS.maxGridExportKw,
    degradationCostPerKwh: BESS_PARAMS.degradationCostPerKwh,
    curtailmentPenaltyPerKwh: BESS_PARAMS.curtailmentPenaltyPerKwh,
    battery: BESS_PARAMS,
  },
  forecastMetricsOnContiguous1154h: {
    seasonalNaive24h: { ...computeForecastMetrics(actualAll, fNaive.preds, RATED_KW, null), clipHours: fNaive.clipHours, clipBiasKw: fNaive.clipBiasKw, clipRecall: `${fNaive.clipRecall}/${fNaive.clipHours}` },
    historyOnlyRidge: { ...computeForecastMetrics(actualAll, fHist.preds, RATED_KW, baseS24.rmse), clipHours: fHist.clipHours, clipBiasKw: fHist.clipBiasKw, clipRecall: `${fHist.clipRecall}/${fHist.clipHours}` },
    gfsSeamlessNwpRidge: { ...computeForecastMetrics(actualAll, fGfs.preds, RATED_KW, baseS24.rmse), clipHours: fGfs.clipHours, clipBiasKw: fGfs.clipBiasKw, clipRecall: `${fGfs.clipRecall}/${fGfs.clipHours}` },
    iconSeamlessNwpRidge: { ...computeForecastMetrics(actualAll, fIcon.preds, RATED_KW, baseS24.rmse), clipHours: fIcon.clipHours, clipBiasKw: fIcon.clipBiasKw, clipRecall: `${fIcon.clipRecall}/${fIcon.clipHours}` },
    ecmwfIfs025NwpRidge: { ...computeForecastMetrics(actualAll, fEcmwf.preds, RATED_KW, baseS24.rmse), clipHours: fEcmwf.clipHours, clipBiasKw: fEcmwf.clipBiasKw, clipRecall: `${fEcmwf.clipRecall}/${fEcmwf.clipHours}` },
  },
  baselineNoStorage: {
    loadKw: 0,
    gridExportKwh: round2(baseExportKwh),
    curtailmentKwh: round2(baseCurtKwh),
    exportRevenueUsd: round2(baseExportRev),
    curtailmentPenaltyUsd: round2(baseCurtPen),
    netValueUsd: round2(baseNetValue),
  },
  strategies,
};

const outPath = path.resolve('data/benchmarks/phase6c_nwp_dispatch_results.json');
fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({
  written: outPath,
  timelineIntegrity: report.timelineIntegrity,
  forecastMetrics: Object.fromEntries(Object.entries(report.forecastMetricsOnContiguous1154h).map(([k, v]) => [k, { rmse: v.rmse, bias: v.bias, clipBiasKw: v.clipBiasKw, clipRecall: v.clipRecall }])),
  baselineNoStorage: report.baselineNoStorage,
  strategies: report.strategies.map((s) => ({ id: s.strategyId, oracle: s.isOracleDiagnostic, netUsd: s.netValueUsd, gainVsNoStor: s.gainVsNoStorageUsd, valueCapturedPct: s.forecastValueCapturedVsNaivePct, curtailAvoidKwh: s.curtailmentAvoidedKwh, valid: s.valid })),
}, null, 2));
