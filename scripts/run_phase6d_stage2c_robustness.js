import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { clamp } from '../backend/src/services/physics.js';
import { computeForecastMetrics, fitRidgeRegression } from '../backend/src/services/forecasting.js';
import { computeSolarElevationDeg } from '../backend/src/services/benchmarkForecast.js';
import {
  computeSolarPosition,
  convertNwpToPvAcKw,
  transposeToPoa,
} from '../backend/src/services/solarPhysics.js';
import { runRollingHorizonDispatch, solveDispatchHorizon } from '../backend/src/services/lpOptimizer.js';

const HOUR_MS = 3_600_000;
const MODELS = ['gfs_seamless', 'icon_seamless', 'ecmwf_ifs025'];

const SITE_CONFIG = {
  siteId: 'pvdaq_2107',
  latitude: 38.996306,
  longitude: -122.134111,
  tiltDeg: 25.0,
  surfaceAzimuthDeg: 180.0,
  albedo: 0.2,
  dcCapacityKw: 893.0,
  listedNominalAcKw: 662.4,
};

const NIGHT_THRESHOLD_DEG = -2.0;
const COMMON_START_MS = Date.parse('2024-03-07T00:00:00Z');
const TEST_START_MS = Date.parse('2024-09-15T05:00:00Z');
const TEST_END_MS = Date.parse('2024-11-02T06:00:00Z');
const EXPECTED_TEST_HOURS = 1154;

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
  let sum = 0, cnt = 0;
  for (let k = 0; k < hours; k += 1) {
    const r = byHourMs.get(endMs - k * HOUR_MS);
    if (r && r.isComplete && Number.isFinite(r.powerKw)) {
      sum += r.powerKw;
      cnt += 1;
    }
  }
  return cnt >= minValid ? sum / cnt : null;
}

// Tariff schedules (all illustrative demonstration assumptions, NOT actual utility PPAs)
function getCaExportTariffUsd(tsIso) {
  const localHour = (new Date(tsIso).getUTCHours() - 7 + 24) % 24;
  if (localHour >= 16 && localHour < 21) return 0.18;
  if (localHour >= 21) return 0.08;
  return 0.04;
}
function getSteepTouExportTariffUsd(tsIso) {
  const localHour = (new Date(tsIso).getUTCHours() - 7 + 24) % 24;
  if (localHour >= 16 && localHour < 21) return 0.30;
  if (localHour >= 21) return 0.08;
  return 0.02;
}
function getFlatExportTariffUsd() {
  return 0.08;
}

const TARIFF_FNS = {
  ca_tou: getCaExportTariffUsd,
  flat_0_08: getFlatExportTariffUsd,
  steep_tou: getSteepTouExportTariffUsd,
};

// Base Phase 6C-r1 BESS configuration
const REF_BESS = {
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

// Sensitivity matrix (1 reference + 11 perturbations = 12 cases)
const CASES = [
  { id: 'ref_phase6c', label: 'Reference (Phase 6C-r1: 500 kW exp, 1000 kWh, 250 kW, 50/50 SoC, CA ToU)', tariff: 'ca_tou', bess: { ...REF_BESS }, fullMatrix: true },
  { id: 'export_400kw', label: 'Tighter export limit (400 kW)', tariff: 'ca_tou', bess: { ...REF_BESS, maxGridExportKw: 400 }, addIconHd: true },
  { id: 'export_600kw', label: 'Looser export limit (600 kW)', tariff: 'ca_tou', bess: { ...REF_BESS, maxGridExportKw: 600 }, addIconHd: true },
  { id: 'bess_500kwh', label: 'Smaller battery capacity (500 kWh)', tariff: 'ca_tou', bess: { ...REF_BESS, capacityKwh: 500 } },
  { id: 'bess_2000kwh', label: 'Larger battery capacity (2000 kWh)', tariff: 'ca_tou', bess: { ...REF_BESS, capacityKwh: 2000 } },
  { id: 'power_125kw', label: 'Lower battery power limit (125 kW)', tariff: 'ca_tou', bess: { ...REF_BESS, maxChargeKw: 125, maxDischargeKw: 125 } },
  { id: 'power_500kw', label: 'Higher battery power limit (500 kW)', tariff: 'ca_tou', bess: { ...REF_BESS, maxChargeKw: 500, maxDischargeKw: 500 } },
  { id: 'soc_init20_term80', label: 'Asymmetric SoC (init 20%, term 80%)', tariff: 'ca_tou', bess: { ...REF_BESS, initialSocPct: 20, terminalSocTargetPct: 80 } },
  { id: 'soc_init80_term20', label: 'Asymmetric SoC (init 80%, term 20%)', tariff: 'ca_tou', bess: { ...REF_BESS, initialSocPct: 80, terminalSocTargetPct: 20 } },
  { id: 'tariff_flat_0_08', label: 'Flat tariff ($0.08/kWh export; pure export-limit value)', tariff: 'flat_0_08', bess: { ...REF_BESS }, addIconHd: true },
  { id: 'tariff_steep_tou', label: 'Steep ToU tariff ($0.02/$0.30/$0.08 export)', tariff: 'steep_tou', bess: { ...REF_BESS }, addIconHd: true },
  { id: 'tariff_high_deg', label: 'Higher degradation cost ($0.04/kWh throughput)', tariff: 'ca_tou', bess: { ...REF_BESS, degradationCostPerKwh: 0.04 } },
];

// =========================================================================
// Statistical helpers (pure, zero dependency, deterministic seeded PRNG)
// =========================================================================
function erf(x) {
  // Abramowitz & Stegun 7.1.26 approximation (max err 1.5e-7)
  const sign = x >= 0 ? 1 : -1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}
const normalCdf = (z) => 0.5 * (1 + erf(z / Math.SQRT2));

function quantileSorted(sorted, q) {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function summarizeDist(arr) {
  const n = arr.length;
  const sorted = [...arr].sort((a, b) => a - b);
  const mean = arr.reduce((s, x) => s + x, 0) / n;
  const variance = n > 1 ? arr.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1) : 0;
  return {
    n,
    sum: round2(arr.reduce((s, x) => s + x, 0)),
    mean: round4(mean),
    std: round4(Math.sqrt(variance)),
    median: round4(quantileSorted(sorted, 0.5)),
    p05: round4(quantileSorted(sorted, 0.05)),
    p95: round4(quantileSorted(sorted, 0.95)),
    min: round4(sorted[0]),
    max: round4(sorted[n - 1]),
    positiveCount: arr.filter((x) => x > 0.01).length,
    negativeCount: arr.filter((x) => x < -0.01).length,
    zeroCount: arr.filter((x) => Math.abs(x) <= 0.01).length,
  };
}

// Paired Wilcoxon signed-rank test (two-sided normal approx with tie correction)
function wilcoxonSignedRank(deltas) {
  const nz = deltas.filter((d) => Math.abs(d) > 1e-9);
  const n = nz.length;
  if (n < 6) return { n, wPlus: null, z: null, pValueTwoSided: null, note: 'too_few_nonzero_pairs' };

  const absPairs = nz.map((d) => ({ d, ad: Math.abs(d) })).sort((a, b) => a.ad - b.ad);
  let tieCorrection = 0;
  let i = 0;
  let wPlus = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && Math.abs(absPairs[j + 1].ad - absPairs[i].ad) < 1e-9) j += 1;
    const avgRank = (i + 1 + j + 1) / 2;
    const t = j - i + 1;
    if (t > 1) tieCorrection += (t ** 3 - t) / 48;
    for (let k = i; k <= j; k += 1) {
      if (absPairs[k].d > 0) wPlus += avgRank;
    }
    i = j + 1;
  }
  const meanW = (n * (n + 1)) / 4;
  const varW = (n * (n + 1) * (2 * n + 1)) / 24 - tieCorrection;
  if (varW <= 0) return { n, wPlus: round2(wPlus), z: 0, pValueTwoSided: 1 };
  const z = (wPlus - meanW) / Math.sqrt(varW);
  const p = 2 * (1 - normalCdf(Math.abs(z)));
  return { n, wPlus: round2(wPlus), z: round4(z), pValueTwoSided: round4(p) };
}

// Exact two-sided binomial sign test
function signTest(deltas) {
  const wins = deltas.filter((d) => d > 0.01).length;
  const losses = deltas.filter((d) => d < -0.01).length;
  const n = wins + losses;
  if (n === 0) return { wins, losses, n: 0, pValueTwoSided: 1 };
  const k = Math.min(wins, losses);
  // Compute sum_{i=0..k} C(n, i) * 0.5^n via log-gamma-free multiplicative recurrence
  let logFact = new Array(n + 1).fill(0);
  for (let i = 1; i <= n; i += 1) logFact[i] = logFact[i - 1] + Math.log(i);
  let tail = 0;
  for (let i = 0; i <= k; i += 1) {
    tail += Math.exp(logFact[n] - logFact[i] - logFact[n - i] - n * Math.LN2);
  }
  return { wins, losses, n, pValueTwoSided: round4(Math.min(1, 2 * tail)) };
}

// Deterministic seeded moving-block bootstrap for total net-value difference
function blockBootstrapTotalCi(dailyDeltas, { blockSize = 3, resamples = 10000, seed = 20261227 } = {}) {
  const n = dailyDeltas.length;
  let state = seed >>> 0;
  const rand = () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const totals = new Array(resamples);
  const maxStart = Math.max(0, n - blockSize);
  for (let b = 0; b < resamples; b += 1) {
    let sum = 0;
    let filled = 0;
    while (filled < n) {
      const st = Math.floor(rand() * (maxStart + 1));
      const take = Math.min(blockSize, n - filled);
      for (let j = 0; j < take; j += 1) sum += dailyDeltas[st + j];
      filled += take;
    }
    totals[b] = sum;
  }
  totals.sort((a, b) => a - b);
  return {
    blockSizeDays: blockSize,
    resamples,
    ci95LowUsd: round2(quantileSorted(totals, 0.025)),
    ci95HighUsd: round2(quantileSorted(totals, 0.975)),
    probPositive: round4(totals.filter((x) => x > 0).length / resamples),
  };
}

function compareHourlyValueSeries(candHourly, refHourly) {
  assert.equal(candHourly.length, refHourly.length);
  const hourlyDeltas = candHourly.map((c, i) => c - refHourly[i]);

  // Group into 48 complete 24-hour blocks (excluding final 2-hour tail for balanced statistical tests)
  const fullDays = Math.floor(hourlyDeltas.length / 24);
  const dailyDeltas = [];
  for (let d = 0; d < fullDays; d += 1) {
    let s = 0;
    for (let h = 0; h < 24; h += 1) s += hourlyDeltas[d * 24 + h];
    dailyDeltas.push(s);
  }
  const tailDelta = hourlyDeltas.slice(fullDays * 24).reduce((s, x) => s + x, 0);

  const posSorted = [...dailyDeltas].filter((x) => x > 0).sort((a, b) => b - a);
  const grossPos = posSorted.reduce((s, x) => s + x, 0);
  const topSum = (k) => posSorted.slice(0, k).reduce((s, x) => s + x, 0);
  const totalNet = hourlyDeltas.reduce((s, x) => s + x, 0);

  return {
    totalDeltaUsd: round2(totalNet),
    tail2hDeltaUsd: round2(tailDelta),
    hourly: summarizeDist(hourlyDeltas),
    daily48CompleteBlocks: summarizeDist(dailyDeltas),
    wilcoxonDaily: wilcoxonSignedRank(dailyDeltas),
    signTestDaily: signTest(dailyDeltas),
    bootstrap95CiTotalUsd: blockBootstrapTotalCi(dailyDeltas),
    concentration: {
      grossPositiveDailyUsd: round2(grossPos),
      top1DayPositiveUsd: round2(topSum(1)),
      top3DaysPositiveUsd: round2(topSum(3)),
      top5DaysPositiveUsd: round2(topSum(5)),
      top1ShareOfGrossPositivePct: grossPos > 0.01 ? round2((topSum(1) / grossPos) * 100) : null,
      top3ShareOfGrossPositivePct: grossPos > 0.01 ? round2((topSum(3) / grossPos) * 100) : null,
      top5ShareOfGrossPositivePct: grossPos > 0.01 ? round2((topSum(5) / grossPos) * 100) : null,
    },
  };
}

// =========================================================================
// Load datasets & train all Stage 2C models strictly on pre-validation train
// =========================================================================
function buildSharedContext() {
  const pvByMs = new Map();
  for (const r of loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_hourly.csv'))) {
    const tsMs = Date.parse(r.ts);
    pvByMs.set(tsMs, {
      ts: r.ts, tsMs,
      powerKw: toOptNum(r.power_kw),
      isComplete: r.is_complete_hour === '1',
      hasIrradiance: r.has_irradiance === '1',
      poaWm2: r.has_irradiance === '1' ? toOptNum(r.poa_irradiance_wm2) : NaN,
      ambientTempC: toOptNum(r.ambient_temp_c),
      windSpeedMs: toOptNum(r.wind_speed_ms),
    });
  }

  const nwp6aByModel = Object.fromEntries(MODELS.map((m) => [m, new Map()]));
  for (const r of loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv'))) {
    const m = nwp6aByModel[r.model];
    if (!m) continue;
    m.set(Date.parse(r.valid_at), {
      siteId: r.site_id, model: r.model,
      issuedMs: Date.parse(r.issued_at), validMs: Date.parse(r.valid_at),
      ghiWm2: toOptNum(r.ghi_wm2), ghiInstantWm2: toOptNum(r.ghi_instant_wm2),
      dniWm2: toOptNum(r.dni_wm2), dhiWm2: toOptNum(r.dhi_wm2),
      ambientTempC: toOptNum(r.ambient_temp_c), cloudCoverPct: toOptNum(r.cloud_cover_pct),
      windSpeed10mMs: toOptNum(r.wind_speed_10m_ms),
    });
  }

  const nwp6dByModel = Object.fromEntries(MODELS.map((m) => [m, new Map()]));
  for (const r of loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_nwp_phase6d_instant.csv'))) {
    const m = nwp6dByModel[r.model];
    if (!m) continue;
    m.set(Date.parse(r.valid_at), {
      siteId: r.site_id, model: r.model,
      issuedMs: Date.parse(r.issued_at), validMs: Date.parse(r.valid_at),
      dniInstantWm2: toOptNum(r.dni_instant_wm2),
      dhiInstantWm2: toOptNum(r.dhi_instant_wm2),
      gtiInstantWm2: toOptNum(r.gti_instant_wm2),
    });
  }

  const getMergedNwp = (modelName, validMs) => {
    const a = nwp6aByModel[modelName].get(validMs);
    const d = nwp6dByModel[modelName].get(validMs);
    if (!a || !d || a.issuedMs !== d.issuedMs) return null;
    return { ...a, dniInstantWm2: d.dniInstantWm2, dhiInstantWm2: d.dhiInstantWm2, gtiInstantWm2: d.gtiInstantWm2 };
  };

  const hasValidLegacy6aNwp = (n) => Boolean(
    n && Number.isFinite(n.ghiInstantWm2) && Number.isFinite(n.ghiWm2) && Number.isFinite(n.dniWm2) &&
    Number.isFinite(n.dhiWm2) && Number.isFinite(n.ambientTempC) && Number.isFinite(n.cloudCoverPct) && Number.isFinite(n.windSpeed10mMs)
  );

  const computeStrictPoa = (tsMs, n, poaModel) => {
    if (!n || !Number.isFinite(n.ghiInstantWm2) || !Number.isFinite(n.dniInstantWm2) || !Number.isFinite(n.dhiInstantWm2)) return null;
    if (n.ghiInstantWm2 < 0 || n.dniInstantWm2 < 0 || n.dhiInstantWm2 < 0) return null;
    const solarPos = computeSolarPosition(tsMs, SITE_CONFIG.latitude, SITE_CONFIG.longitude);
    return transposeToPoa({
      ghiWm2: n.ghiInstantWm2, dniWm2: n.dniInstantWm2, dhiWm2: n.dhiInstantWm2,
      solarPos, tiltDeg: SITE_CONFIG.tiltDeg, surfaceAzimuthDeg: SITE_CONFIG.surfaceAzimuthDeg,
      albedo: SITE_CONFIG.albedo, model: poaModel, dayOfYear: solarPos.dayOfYear,
    });
  };

  const preTestTimes = [...pvByMs.keys()].filter((ms) => ms >= COMMON_START_MS && ms < TEST_START_MS).sort((a, b) => a - b);
  const trainCutoffMs = preTestTimes[Math.floor(preTestTimes.length * 0.75)];
  const trainTimes = preTestTimes.filter((ms) => ms <= trainCutoffMs);
  const trainPowers = trainTimes.map((ms) => pvByMs.get(ms)).filter((r) => r?.isComplete && Number.isFinite(r.powerKw)).map((r) => r.powerKw);
  const acCeilingKw = round2(Math.max(...trainPowers)); // Scenario B: 704.80 kW

  const clampSolar = (rawPred, targetMs, ceilingKw = SITE_CONFIG.dcCapacityKw * 1.1) =>
    computeSolarElevationDeg(targetMs, SITE_CONFIG.latitude, SITE_CONFIG.longitude) < NIGHT_THRESHOLD_DEG
      ? 0
      : clamp(rawPred, 0, ceilingKw);

  // Train history-only Ridge
  const hx = [], hy = [];
  for (const targetMs of trainTimes) {
    const tRow = pvByMs.get(targetMs), originMs = targetMs - 24 * HOUR_MS;
    const oRow = pvByMs.get(originMs), b168 = pvByMs.get(targetMs - 168 * HOUR_MS);
    const ma24 = meanOfValidWindow(pvByMs, originMs, 24, 20);
    if (!tRow?.isComplete || !oRow?.isComplete || !b168?.isComplete || ma24 === null) continue;
    hx.push([oRow.powerKw, b168.powerKw, ma24, ...calendarFeatures(targetMs)]);
    hy.push(tRow.powerKw);
  }
  const histModel = fitRidgeRegression(hx, hy, 1.5);

  // Train all per-NWP-model forecasters strictly on `trainTimes`
  const models = {};
  for (const m of MODELS) {
    const fitDerateFromPoaFn = (poaFn) => {
      let num = 0, den = 0;
      for (const targetMs of trainTimes) {
        const pv = pvByMs.get(targetMs), n = getMergedNwp(m, targetMs);
        if (!pv?.isComplete || !n || n.issuedMs > targetMs - 24 * HOUR_MS || !Number.isFinite(n.ambientTempC) || !Number.isFinite(n.windSpeed10mMs)) continue;
        const poa = poaFn(targetMs, n);
        if (!Number.isFinite(poa) || poa <= 0) continue;
        const conv = convertNwpToPvAcKw({ poaWm2: poa, ambientTempC: n.ambientTempC, windSpeedMs: n.windSpeed10mMs, dcCapacityKw: SITE_CONFIG.dcCapacityKw, acCeilingKw: SITE_CONFIG.dcCapacityKw * 2, systemDerate: 1.0, tempModel: 'faiman' });
        if (conv.acPreClipKw < 20 || pv.powerKw >= acCeilingKw * 0.95) continue;
        num += conv.acPreClipKw * pv.powerKw;
        den += conv.acPreClipKw * conv.acPreClipKw;
      }
      return round4(den > 0 ? clamp(num / den, 0.5, 1.25) : 1.0);
    };

    const derateIso = fitDerateFromPoaFn((ts, n) => computeStrictPoa(ts, n, 'isotropic')?.poaTotalWm2);
    const derateHd = fitDerateFromPoaFn((ts, n) => computeStrictPoa(ts, n, 'hay_davies')?.poaTotalWm2);
    const derateGti = fitDerateFromPoaFn((ts, n) => (Number.isFinite(n.gtiInstantWm2) && n.gtiInstantWm2 >= 0 ? n.gtiInstantWm2 : NaN));

    // Raw-GHI Ridge
    const rx = [], ry = [];
    for (const targetMs of trainTimes) {
      const tRow = pvByMs.get(targetMs), originMs = targetMs - 24 * HOUR_MS;
      const oRow = pvByMs.get(originMs), b168 = pvByMs.get(targetMs - 168 * HOUR_MS);
      const ma24 = meanOfValidWindow(pvByMs, originMs, 24, 20);
      const nwp = nwp6aByModel[m].get(targetMs);
      if (!tRow?.isComplete || !oRow?.isComplete || !b168?.isComplete || ma24 === null || !hasValidLegacy6aNwp(nwp)) continue;
      rx.push([nwp.ghiInstantWm2, nwp.ghiWm2, nwp.dniWm2, nwp.dhiWm2, nwp.ambientTempC, nwp.cloudCoverPct, nwp.windSpeed10mMs, nwp.ghiInstantWm2 * nwp.ambientTempC * 0.01, oRow.powerKw, b168.powerKw, ma24, ...calendarFeatures(targetMs)]);
      ry.push(tRow.powerKw);
    }
    const rawRidge = fitRidgeRegression(rx, ry, 1.5);

    const trainPoaRidge = (poaModel, derate) => {
      const px = [], py = [], rows = [];
      for (const targetMs of trainTimes) {
        const tRow = pvByMs.get(targetMs), originMs = targetMs - 24 * HOUR_MS;
        const oRow = pvByMs.get(originMs), b168 = pvByMs.get(targetMs - 168 * HOUR_MS);
        const ma24 = meanOfValidWindow(pvByMs, originMs, 24, 20);
        const n = getMergedNwp(m, targetMs);
        if (!tRow?.isComplete || !oRow?.isComplete || !b168?.isComplete || ma24 === null || !n) continue;
        if (!Number.isFinite(n.ambientTempC) || !Number.isFinite(n.cloudCoverPct) || !Number.isFinite(n.windSpeed10mMs)) continue;
        const poaRes = computeStrictPoa(targetMs, n, poaModel);
        if (!poaRes?.isValid) continue;
        const conv = convertNwpToPvAcKw({ poaWm2: poaRes.poaTotalWm2, ambientTempC: n.ambientTempC, windSpeedMs: n.windSpeed10mMs, dcCapacityKw: SITE_CONFIG.dcCapacityKw, acCeilingKw, systemDerate: derate, tempModel: 'faiman' });
        const feat = [conv.acPowerKw, poaRes.poaTotalWm2, conv.cellTempC, poaRes.poaTotalWm2 * conv.cellTempC * 0.01, n.cloudCoverPct, n.windSpeed10mMs, oRow.powerKw, b168.powerKw, ma24, ...calendarFeatures(targetMs)];
        px.push(feat);
        py.push(tRow.powerKw);
        rows.push({ targetMs, feat, y: tRow.powerKw });
      }
      const model = fitRidgeRegression(px, py, 1.5);
      // Explicit training-only post-clamp additive residual bias (note: unpenalized intercept already centers pre-clamp train mean!)
      let resSum = 0;
      for (const r of rows) {
        resSum += r.y - clampSolar(model.predict(r.feat), r.targetMs, acCeilingKw);
      }
      const postClampBiasKw = round4(resSum / rows.length);
      return { model, postClampBiasKw, trainSamples: rows.length };
    };

    const ridgeIso = trainPoaRidge('isotropic', derateIso);
    const ridgeHd = trainPoaRidge('hay_davies', derateHd);

    // Precompute exact 1,154-hour deterministic prediction arrays (zero runtime recomputation)
    const testPreds = {
      raw_ghi_ridge: [],
      physics_isotropic: [],
      physics_hay_davies: [],
      open_meteo_gti_phys: [],
      physics_ridge_iso: [],
      physics_ridge_hd: [],
      physics_ridge_hd_bias_corr: [],
    };
    const issuedMsArr = [];
    for (let tsMs = TEST_START_MS; tsMs <= TEST_END_MS; tsMs += HOUR_MS) {
      const lag24 = pvByMs.get(tsMs - 24 * HOUR_MS)?.powerKw ?? 0;
      const lag168 = pvByMs.get(tsMs - 168 * HOUR_MS)?.powerKw ?? lag24;
      const ma24 = meanOfValidWindow(pvByMs, tsMs - 24 * HOUR_MS, 24, 20) ?? lag24;
      const n = getMergedNwp(m, tsMs);
      assert.ok(n && n.issuedMs <= tsMs - 24 * HOUR_MS);
      issuedMsArr.push(n.issuedMs);

      testPreds.raw_ghi_ridge.push(clampSolar(rawRidge.predict([n.ghiInstantWm2, n.ghiWm2, n.dniWm2, n.dhiWm2, n.ambientTempC, n.cloudCoverPct, n.windSpeed10mMs, n.ghiInstantWm2 * n.ambientTempC * 0.01, lag24, lag168, ma24, ...calendarFeatures(tsMs)]), tsMs));

      const pIso = computeStrictPoa(tsMs, n, 'isotropic');
      const pHd = computeStrictPoa(tsMs, n, 'hay_davies');
      const cIso = convertNwpToPvAcKw({ poaWm2: pIso.poaTotalWm2, ambientTempC: n.ambientTempC, windSpeedMs: n.windSpeed10mMs, dcCapacityKw: SITE_CONFIG.dcCapacityKw, acCeilingKw, systemDerate: derateIso, tempModel: 'faiman' });
      const cHd = convertNwpToPvAcKw({ poaWm2: pHd.poaTotalWm2, ambientTempC: n.ambientTempC, windSpeedMs: n.windSpeed10mMs, dcCapacityKw: SITE_CONFIG.dcCapacityKw, acCeilingKw, systemDerate: derateHd, tempModel: 'faiman' });
      const cGti = convertNwpToPvAcKw({ poaWm2: n.gtiInstantWm2, ambientTempC: n.ambientTempC, windSpeedMs: n.windSpeed10mMs, dcCapacityKw: SITE_CONFIG.dcCapacityKw, acCeilingKw, systemDerate: derateGti, tempModel: 'faiman' });

      testPreds.physics_isotropic.push(cIso.acPowerKw);
      testPreds.physics_hay_davies.push(cHd.acPowerKw);
      testPreds.open_meteo_gti_phys.push(cGti.acPowerKw);

      const rIsoRaw = ridgeIso.model.predict([cIso.acPowerKw, pIso.poaTotalWm2, cIso.cellTempC, pIso.poaTotalWm2 * cIso.cellTempC * 0.01, n.cloudCoverPct, n.windSpeed10mMs, lag24, lag168, ma24, ...calendarFeatures(tsMs)]);
      const rHdRaw = ridgeHd.model.predict([cHd.acPowerKw, pHd.poaTotalWm2, cHd.cellTempC, pHd.poaTotalWm2 * cHd.cellTempC * 0.01, n.cloudCoverPct, n.windSpeed10mMs, lag24, lag168, ma24, ...calendarFeatures(tsMs)]);

      testPreds.physics_ridge_iso.push(clampSolar(rIsoRaw, tsMs, acCeilingKw));
      const hdPred = clampSolar(rHdRaw, tsMs, acCeilingKw);
      testPreds.physics_ridge_hd.push(hdPred);
      testPreds.physics_ridge_hd_bias_corr.push(clampSolar(hdPred + ridgeHd.postClampBiasKw, tsMs, acCeilingKw));
    }

    models[m] = {
      derates: { isotropic: derateIso, hay_davies: derateHd, open_meteo_gti_independent: derateGti },
      postClampTrainBiasKw: { ridge_hd: ridgeHd.postClampBiasKw, ridge_iso: ridgeIso.postClampBiasKw },
      issuedMsArr,
      testPreds,
    };
  }

  // Realized meter hours (contiguous 1,154h)
  const testTimes = [];
  const actualKw = [];
  const naivePreds = [];
  for (let tsMs = TEST_START_MS; tsMs <= TEST_END_MS; tsMs += HOUR_MS) {
    const row = pvByMs.get(tsMs);
    assert.ok(row?.isComplete && Number.isFinite(row.powerKw));
    testTimes.push(tsMs);
    actualKw.push(row.powerKw);
    naivePreds.push(pvByMs.get(tsMs - 24 * HOUR_MS)?.powerKw ?? 0);
  }
  assert.equal(testTimes.length, EXPECTED_TEST_HOURS);

  return { pvByMs, testTimes, actualKw, naivePreds, models, acCeilingKw, trainCutoffMs, histModel };
}

function computeEventMetrics(actuals, preds, thresholdKw) {
  let tp = 0, fp = 0, fn = 0, biasSum = 0;
  for (let i = 0; i < actuals.length; i += 1) {
    const a = actuals[i] > thresholdKw;
    const p = preds[i] > thresholdKw;
    if (a) {
      biasSum += preds[i] - actuals[i];
      if (p) tp += 1; else fn += 1;
    } else if (p) {
      fp += 1;
    }
  }
  const actualCount = tp + fn;
  const predCount = tp + fp;
  const precision = predCount > 0 ? tp / predCount : null;
  const recall = actualCount > 0 ? tp / actualCount : null;
  const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
  return {
    thresholdKw, actualCount, predictedCount: predCount, tp, fp, fn,
    precision: precision !== null ? round4(precision) : null,
    recall: recall !== null ? round4(recall) : null,
    f1: f1 !== null ? round4(f1) : null,
    biasOnActualEventHoursKw: actualCount > 0 ? round2(biasSum / actualCount) : null,
  };
}

function buildStepsForCase(ctx, c) {
  const tariffFn = TARIFF_FNS[c.tariff];
  return ctx.testTimes.map((tsMs, i) => {
    const tsIso = new Date(tsMs).toISOString();
    const exp = tariffFn(tsIso);
    return { ts: tsIso, tsMs, genKw: ctx.actualKw[i], loadKw: 0, importRate: round4(exp + 0.03), exportRate: exp };
  });
}

function getStrategiesForCase(c) {
  if (c.fullMatrix) {
    const list = [{ id: 'seasonal_naive_24h', type: 'naive', model: null, label: 'Seasonal-Naive 24h' }];
    for (const m of MODELS) {
      list.push(
        { id: `raw_ghi_ridge_${m}`, type: 'nwp', key: 'raw_ghi_ridge', model: m, label: `Raw-GHI Ridge (${m})` },
        { id: `physics_isotropic_${m}`, type: 'nwp', key: 'physics_isotropic', model: m, label: `Physics Isotropic (${m})` },
        { id: `physics_hay_davies_${m}`, type: 'nwp', key: 'physics_hay_davies', model: m, label: `Physics Hay-Davies (${m})` },
        { id: `open_meteo_gti_phys_${m}`, type: 'nwp', key: 'open_meteo_gti_phys', model: m, label: `Open-Meteo GTI Cross-Check (${m})` },
        { id: `physics_ridge_iso_${m}`, type: 'nwp', key: 'physics_ridge_iso', model: m, label: `Physics Ridge Isotropic (${m})` },
        { id: `physics_ridge_hd_${m}`, type: 'nwp', key: 'physics_ridge_hd', model: m, label: `Physics Ridge Hay-Davies (${m})` },
        { id: `physics_ridge_hd_bias_corr_${m}`, type: 'nwp', key: 'physics_ridge_hd_bias_corr', model: m, label: `Physics Ridge HD + Post-Clamp Bias (${m})` },
      );
    }
    return list;
  }

  const list = [
    { id: 'seasonal_naive_24h', type: 'naive', model: null, label: 'Seasonal-Naive 24h' },
    { id: 'raw_ghi_ridge_ecmwf_ifs025', type: 'nwp', key: 'raw_ghi_ridge', model: 'ecmwf_ifs025', label: 'Raw-GHI Ridge (ecmwf_ifs025)' },
    { id: 'physics_isotropic_ecmwf_ifs025', type: 'nwp', key: 'physics_isotropic', model: 'ecmwf_ifs025', label: 'Physics Isotropic (ecmwf_ifs025)' },
    { id: 'physics_hay_davies_ecmwf_ifs025', type: 'nwp', key: 'physics_hay_davies', model: 'ecmwf_ifs025', label: 'Physics Hay-Davies (ecmwf_ifs025)' },
    { id: 'physics_ridge_hd_ecmwf_ifs025', type: 'nwp', key: 'physics_ridge_hd', model: 'ecmwf_ifs025', label: 'Physics Ridge Hay-Davies (ecmwf_ifs025)' },
  ];
  if (c.addIconHd) {
    list.push({ id: 'physics_hay_davies_icon_seamless', type: 'nwp', key: 'physics_hay_davies', model: 'icon_seamless', label: 'Physics Hay-Davies (icon_seamless)' });
  }
  return list;
}

async function runCase(caseId) {
  const c = CASES.find((x) => x.id === caseId);
  assert.ok(c, `Unknown caseId: ${caseId}`);
  const ctx = buildSharedContext();
  const realizedSteps = buildStepsForCase(ctx, c);
  const bess = c.bess;

  // No-storage baseline
  let baseExportKwh = 0, baseCurtKwh = 0, baseExportRev = 0, baseCurtPen = 0;
  for (const s of realizedSteps) {
    const exp = Math.min(s.genKw, bess.maxGridExportKw);
    const curt = Math.max(0, s.genKw - exp);
    baseExportKwh += exp;
    baseCurtKwh += curt;
    baseExportRev += exp * s.exportRate;
    baseCurtPen += curt * bess.curtailmentPenaltyPerKwh;
  }
  const baseNetValue = baseExportRev - baseCurtPen;
  const exportLimitEventHours = realizedSteps.filter((s) => s.genKw > bess.maxGridExportKw).length;

  let totalHorizonChecks = 0;
  let causalViolations = 0;

  const extractHourlyNetValue = (timeline, steps) =>
    timeline.map((row, i) => {
      const expRate = steps[i].exportRate;
      const impRate = row.importRate;
      return row.gridExportKw * expRate - row.gridImportKw * impRate - Math.abs(row.batteryKw) * bess.degradationCostPerKwh - row.curtailmentKw * bess.curtailmentPenaltyPerKwh;
    });

  const constraintCounts = (timeline) => ({
    gridExportLimitedHours: timeline.filter((r) => r.gridExportKw >= bess.maxGridExportKw - 0.1).length,
    curtailmentActiveHours: timeline.filter((r) => r.curtailmentKw > 0.1).length,
    batteryChargePowerLimitedHours: timeline.filter((r) => r.batteryKw >= bess.maxChargeKw - 0.1).length,
    batteryDischargePowerLimitedHours: timeline.filter((r) => r.batteryKw <= -bess.maxDischargeKw + 0.1).length,
    batteryMinSocHours: timeline.filter((r) => r.socPct <= bess.minSocPct + 0.1).length,
    batteryMaxSocHours: timeline.filter((r) => r.socPct >= bess.maxSocPct - 0.1).length,
  });

  const stratList = getStrategiesForCase(c);
  const results = {};
  const hourlyMap = {};

  for (const st of stratList) {
    const predArr = st.type === 'naive' ? ctx.naivePreds : ctx.models[st.model].testPreds[st.key];
    const issuedArr = st.type === 'naive' ? null : ctx.models[st.model].issuedMsArr;

    // On reference case, if postClampBiasKw === 0, predictions are identical to physics_ridge_hd — still run cleanly
    const provider = (t, h) => {
      const originMs = realizedSteps[t].tsMs;
      const out = [];
      for (let k = 0; k < h; k += 1) {
        const targetMs = originMs + k * HOUR_MS;
        const stepRow = realizedSteps[t + k];
        assert.equal(stepRow.tsMs, targetMs);
        if (issuedArr && issuedArr[t + k] > originMs) {
          causalViolations += 1;
          throw new Error(`Causal violation in ${st.id}`);
        }
        totalHorizonChecks += 1;
        out.push({ ts: stepRow.ts, genKw: predArr[t + k], loadKw: 0, importRate: stepRow.importRate, exportRate: stepRow.exportRate });
      }
      return out;
    };

    const res = await runRollingHorizonDispatch({
      realizedSteps,
      forecastProvider: provider,
      horizonHours: 24,
      ...bess,
      reserveEnergyKwh: 0,
    });

    const netValue = -res.costs.totalOperatingCost;
    const hourlyVal = extractHourlyNetValue(res.timeline, realizedSteps);
    const hourlySum = hourlyVal.reduce((s, x) => s + x, 0);
    assert.ok(Math.abs(hourlySum - netValue) < 1.5, `Hourly reconciliation drift ${hourlySum} vs ${netValue} in ${st.id}`);

    hourlyMap[st.id] = hourlyVal;
    results[st.id] = {
      strategyId: st.id,
      label: st.label,
      model: st.model,
      isOracleDiagnostic: false,
      netValueUsd: round2(netValue),
      gainVsNoStorageUsd: round2(netValue - baseNetValue),
      exportRevenueUsd: round2(res.costs.exportRevenue),
      degradationCostUsd: round2(res.costs.degradationCost),
      curtailmentPenaltyUsd: round2(res.costs.curtailmentPenaltyCost),
      curtailmentKwh: round2(res.totals.curtailmentKwh),
      curtailmentAvoidedKwh: round2(baseCurtKwh - res.totals.curtailmentKwh),
      batteryThroughputKwh: round2(res.totals.batteryThroughputKwh),
      equivalentFullCycles: round2(res.totals.equivalentFullCycles),
      endSocPct: res.terminal.endSocPct,
      constraintViolations: res.validationViolations,
      solverFailures: res.solverFailures,
      valid: res.validationViolations === 0 && res.solverFailures === 0 && res.realizedLimitsRespected,
      bindingConstraints: constraintCounts(res.timeline),
    };
  }

  // Oracle diagnostic (single instant MILP solve per case)
  const oracleRes = await solveDispatchHorizon({ steps: realizedSteps, ...bess, demandChargeWeight: 0 });
  const oracleNet = -oracleRes.costs.totalOperatingCost;
  const oracleEntry = {
    strategyId: 'oracle_perfect_foresight',
    label: 'Perfect-Foresight Oracle (NOT Operational)',
    isOracleDiagnostic: true,
    netValueUsd: round2(oracleNet),
    gainVsNoStorageUsd: round2(oracleNet - baseNetValue),
    curtailmentKwh: round2(oracleRes.totals.curtailmentKwh),
    curtailmentAvoidedKwh: round2(baseCurtKwh - oracleRes.totals.curtailmentKwh),
    batteryThroughputKwh: round2(oracleRes.totals.batteryThroughputKwh),
    endSocPct: oracleRes.terminal.endSocPct,
    valid: oracleRes.validation.valid,
  };

  // Statistical comparisons vs seasonal_naive_24h (and vs matching raw_ghi_ridge on fullMatrix)
  const naiveNet = results.seasonal_naive_24h.netValueUsd;
  const headroom = oracleEntry.netValueUsd - naiveNet;
  const statsVsNaive = {};
  const statsVsRawGhi = {};

  for (const st of stratList) {
    const r = results[st.id];
    r.deltaVsNaiveUsd = round2(r.netValueUsd - naiveNet);
    r.pctDiffVsNaive = naiveNet > 0.01 ? round3(((r.netValueUsd - naiveNet) / naiveNet) * 100) : null;
    r.valueCapturedVsNaivePct = headroom > 0.01 ? round2(((r.netValueUsd - naiveNet) / headroom) * 100) : null;

    if (st.id !== 'seasonal_naive_24h') {
      statsVsNaive[st.id] = compareHourlyValueSeries(hourlyMap[st.id], hourlyMap.seasonal_naive_24h);
      const rawKey = st.model ? `raw_ghi_ridge_${st.model}` : null;
      if (rawKey && hourlyMap[rawKey] && st.id !== rawKey) {
        statsVsRawGhi[st.id] = compareHourlyValueSeries(hourlyMap[st.id], hourlyMap[rawKey]);
      }
    }
  }

  // Forecast accuracy summary only once (on ref_phase6c)
  let forecastComparison = null;
  if (c.fullMatrix) {
    const baseM = computeForecastMetrics(ctx.actualKw, ctx.naivePreds, SITE_CONFIG.dcCapacityKw, null);
    forecastComparison = {
      acCeilingKwUsed: ctx.acCeilingKw,
      baselines: {
        seasonal_naive_24h: {
          ...baseM,
          highOutput500KwEvents: computeEventMetrics(ctx.actualKw, ctx.naivePreds, 500),
        },
      },
      models: {},
    };
    for (const m of MODELS) {
      forecastComparison.models[m] = {
        derates: ctx.models[m].derates,
        postClampTrainBiasKw: ctx.models[m].postClampTrainBiasKw,
        strategies: Object.fromEntries(
          Object.entries(ctx.models[m].testPreds).map(([k, preds]) => [
            k,
            {
              ...computeForecastMetrics(ctx.actualKw, preds, SITE_CONFIG.dcCapacityKw, baseM.rmse),
              highOutput500KwEvents: computeEventMetrics(ctx.actualKw, preds, 500),
            },
          ])
        ),
      };
    }
  }

  return {
    caseId: c.id,
    label: c.label,
    tariff: c.tariff,
    bess,
    realizedExportLimitEventHours: exportLimitEventHours,
    totalHorizonChecks,
    causalViolations,
    baselineNoStorage: {
      gridExportKwh: round2(baseExportKwh),
      curtailmentKwh: round2(baseCurtKwh),
      netValueUsd: round2(baseNetValue),
    },
    oracleDiagnostic: oracleEntry,
    strategies: results,
    statsVsNaive,
    statsVsRawGhi,
    ...(forecastComparison ? { forecastComparison } : {}),
  };
}

// =========================================================================
// CLI entry: --worker-case <id> OR parent parallel orchestrator
// =========================================================================
const workerIdx = process.argv.indexOf('--worker-case');
if (workerIdx >= 0) {
  const caseId = process.argv[workerIdx + 1];
  const outIdx = process.argv.indexOf('--out');
  const outFile = process.argv[outIdx + 1];
  const data = await runCase(caseId);
  fs.writeFileSync(outFile, JSON.stringify(data));
  process.exit(0);
}

// Parent orchestrator: run up to 6 parallel Node worker processes
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridlens-stage2c-'));
const maxWorkers = Math.min(6, Math.max(1, os.cpus().length - 1));
console.log(`Running ${CASES.length} Stage 2C cases across ${maxWorkers} parallel Node workers...`);

const tStart = performance.now();
const caseResults = {};
const queue = [...CASES];

async function runNext() {
  while (queue.length > 0) {
    const c = queue.shift();
    const outFile = path.join(tmpDir, `${c.id}.json`);
    const t0 = performance.now();
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [process.argv[1], '--worker-case', c.id, '--out', outFile], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`Worker ${c.id} failed (exit ${code}): ${stderr}`));
      });
    });
    caseResults[c.id] = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    console.log(`  done: ${c.id} (${((performance.now() - t0) / 1000).toFixed(1)}s, checks=${caseResults[c.id].totalHorizonChecks}, viol=${caseResults[c.id].causalViolations})`);
  }
}

await Promise.all(Array.from({ length: maxWorkers }, () => runNext()));
fs.rmSync(tmpDir, { recursive: true, force: true });

const totalHorizonChecks = Object.values(caseResults).reduce((s, r) => s + r.totalHorizonChecks, 0);
const totalCausalViolations = Object.values(caseResults).reduce((s, r) => s + r.causalViolations, 0);
assert.equal(totalCausalViolations, 0);

// Exact parity check vs Stage 2B / Phase 6C-r1
const p6c = JSON.parse(fs.readFileSync(path.resolve('data/benchmarks/phase6c_nwp_dispatch_results.json'), 'utf8'));
const ref = caseResults.ref_phase6c;
const p6cNaive = p6c.strategies.find((s) => s.strategyId === 'rolling_seasonal_naive_24h').netValueUsd;
const p6cOracle = p6c.strategies.find((s) => s.strategyId === 'oracle_perfect_foresight_milp').netValueUsd;
assert.equal(ref.strategies.seasonal_naive_24h.netValueUsd, p6cNaive, 'Naive parity mismatch!');
assert.equal(ref.oracleDiagnostic.netValueUsd, p6cOracle, 'Oracle parity mismatch!');

// Also compare transposition evaluation summary straight from Stage 2B JSON (read-only cross-link)
const s2b = JSON.parse(fs.readFileSync(path.resolve('data/benchmarks/phase6d_solar_physics_results.json'), 'utf8'));
const transpositionSummary = Object.fromEntries(
  MODELS.map((m) => [
    m,
    {
      heldOutTestWindow: s2b.evaluationA_irradianceTransposition[m].heldOutTestWindow.metricsVsMeasuredPoa,
      heldOutMonthlyBias: s2b.evaluationA_irradianceTransposition[m].heldOutTestWindow.monthlyBiasWm2,
      heldOutElevationBias: s2b.evaluationA_irradianceTransposition[m].heldOutTestWindow.elevationBinBiasWm2,
      fullCommonWindow: s2b.evaluationA_irradianceTransposition[m].fullCommonWindow.metricsVsMeasuredPoa,
    },
  ])
);

const output = {
  schemaVersion: '1.0.0',
  phase: '6D-Stage2C',
  generatedAt: new Date().toISOString(),
  elapsedSeconds: round2((performance.now() - tStart) / 1000),
  projectIdentity: 'Integration of AI and IoT for Smart Renewable Energy Management',
  terminologyNote: {
    inverter_ac_clipping: 'DC-to-AC saturation at inverter ceiling (listed 662.4 kW nominal / 704.8 kW train-calibrated).',
    grid_export_limitation: 'Interconnection export cap (500 kW in reference case; 400/600 kW in sensitivity). The 500 kW threshold is a grid export-limit / high-output event — NOT inverter clipping.',
    battery_power_limitation: 'Battery charge/discharge rate ceiling (250 kW reference; 125/500 kW in sensitivity).',
    battery_energy_limitation: 'Battery SoC / energy capacity ceiling (15%–95% of 1000 kWh reference; 500/2000 kWh in sensitivity).',
  },
  parityCheckVsPhase6cR1: {
    naiveRefUsd: p6cNaive, stage2cNaiveUsd: ref.strategies.seasonal_naive_24h.netValueUsd,
    oracleRefUsd: p6cOracle, stage2cOracleUsd: ref.oracleDiagnostic.netValueUsd,
    exactMatch: true,
  },
  totalHorizonChecks,
  totalCausalViolations,
  excludedModelsNote: 'physics_poa_trailing_pr is excluded from promotion candidates per Stage 2C instructions after poor Stage 2B performance.',
  transpositionSummaryFromStage2B: transpositionSummary,
  referenceForecastComparison: ref.forecastComparison,
  cases: Object.fromEntries(CASES.map((c) => {
    const r = { ...caseResults[c.id] };
    delete r.forecastComparison;
    return [c.id, r];
  })),
};

const outPath = path.resolve('data/benchmarks/phase6d_stage2c_robustness_results.json');
fs.writeFileSync(outPath, JSON.stringify(output, null, 2));
console.log(`\nSTAGE 2C COMPLETE in ${output.elapsedSeconds}s -> ${outPath}`);
console.log(`Total causal horizon checks: ${totalHorizonChecks}, violations: ${totalCausalViolations}`);
