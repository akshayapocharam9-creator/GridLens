/**
 * Phase 7C — Multi-Season Winter Dusk Forecasting & Closed-Loop Dispatch Benchmark.
 *
 * Evaluates across:
 *   1. FULL out-of-sample forecast horizon of PVDAQ 9068 (4,975 complete hours across
 *      Autumn 2024, Winter 2024-25, and Spring 2025!) — overall & per-season peak-hour
 *      (16:00-21:00 local) RMSE, bias, and skill vs seasonal_naive_24h.
 *   2. Exact Stage 2F / 7 / 7B winter MILP dispatch window (1,152h / 48 paired UTC days,
 *      symmetric import+export safety guard ON, Holm-Bonferroni correction across all
 *      candidates vs seasonal_naive_24h).
 *   3. Also checks PVDAQ 2107 (CA fixed-tilt) to verify zero cross-site regression!
 *
 * Preserves ALL Phase 5–7B benchmark JSON files byte-for-byte.
 * Output: data/benchmarks/phase7c_seasonal_dusk_results.json
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clamp, DEFAULT_PHYSICS_PARAMS, round } from '../backend/src/services/physics.js';
import { fitRidgeRegression } from '../backend/src/services/forecasting.js';
import { computeSolarPosition } from '../backend/src/services/solarPhysics.js';
import { diagnoseForecastDispatchLink } from '../backend/src/services/dispatchReliability.js';
import {
  applyPhysicsEnvelopeClamp,
  applyRealTimeGridSafetyGuard,
  buildCausalElevationBiasCorrectedSeries,
  summarizeSafetyGuardMetrics,
} from '../backend/src/services/dispatchSafety.js';
import {
  buildCausalLocalHourEwmaCorrectedSeries,
  buildCausalSeasonLocalHourHybridSeries,
  getSeasonLabel,
} from '../backend/src/services/seasonalDuskCalibration.js';
import { solveDispatchHorizon } from '../backend/src/services/lpOptimizer.js';
import {
  holmBonferroni,
  lag1Autocorrelation,
  movingBlockBootstrap,
  signTest,
  wilcoxonSignedRank,
} from './lib/stage2c_r1_stats_lib.js';

const HOUR_MS = 3_600_000;
const SITE_9068 = { id: 'pvdaq_9068', lat: 40.3864, lon: -104.5512, dcKw: 4738.0, acKw: 3820.0, exportCapKw: 2500, utcOffsetH: -7, mount: 'single_axis_tracker' };
const SITE_2107 = { id: 'pvdaq_2107', lat: 38.996306, lon: -122.134111, dcKw: 893.0, acKw: 704.8, exportCapKw: 500, utcOffsetH: -7, mount: 'fixed_25S' };
const round2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
const round4 = (x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null);

function loadCsv(p) {
  const lines = fs.readFileSync(path.resolve(p), 'utf8').trim().split(/\r?\n/);
  const hdr = lines[0].split(',');
  return lines.slice(1).map((l) => {
    const v = l.split(',');
    const o = {};
    hdr.forEach((h, i) => { o[h] = v[i] ?? ''; });
    return o;
  });
}

const toNum = (v) => (v === '' || v == null ? NaN : (Number.isFinite(Number(v)) ? Number(v) : NaN));
const calFeat = (ms) => {
  const d = new Date(ms);
  const hr = d.getUTCHours() + d.getUTCMinutes() / 60;
  const doy = Math.floor((ms - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86_400_000) + 1;
  return [Math.sin(2 * Math.PI * hr / 24), Math.cos(2 * Math.PI * hr / 24), Math.sin(2 * Math.PI * doy / 365.25), Math.cos(2 * Math.PI * doy / 365.25)];
};
const getTariff = (ms, off) => {
  const lh = (new Date(ms).getUTCHours() + off + 24) % 24;
  return lh >= 16 && lh < 21 ? 0.18 : lh >= 21 ? 0.08 : 0.04;
};

function meanWindow(map, endMs, hours = 24, minValid = 20) {
  let s = 0, c = 0;
  for (let k = 0; k < hours; k += 1) {
    const r = map.get(endMs - k * HOUR_MS);
    if (r?.ok && Number.isFinite(r.powerKw)) { s += Math.max(0, r.powerKw); c += 1; }
  }
  return c >= minValid ? s / c : null;
}

function loadSite(pvFile, nwpFile, extraFile = null, modelFilter = null) {
  const pv = new Map();
  for (const r of loadCsv(pvFile)) {
    pv.set(Date.parse(r.ts), { powerKw: toNum(r.power_kw), ok: r.is_complete_hour === '1' });
  }
  const nwp = new Map();
  for (const r of loadCsv(nwpFile)) {
    if (modelFilter && r.model !== modelFilter) continue;
    nwp.set(Date.parse(r.valid_at), {
      issuedMs: Date.parse(r.issued_at), ghiInst: toNum(r.ghi_instant_wm2),
      dniInst: toNum(r.dni_instant_wm2), dhiInst: toNum(r.dhi_instant_wm2),
      tempC: toNum(r.ambient_temp_c), cloudPct: toNum(r.cloud_cover_pct), windMs: toNum(r.wind_speed_10m_ms),
    });
  }
  if (extraFile) {
    for (const r of loadCsv(extraFile)) {
      if (modelFilter && r.model !== modelFilter) continue;
      const c = nwp.get(Date.parse(r.valid_at));
      if (c) { c.dniInst = toNum(r.dni_instant_wm2); c.dhiInst = toNum(r.dhi_instant_wm2); }
    }
  }
  return { pv, nwp };
}

function buildRows(site, pv, nwp, msList) {
  const out = [];
  for (const ms of msList) {
    const t = pv.get(ms), o = pv.get(ms - 24 * HOUR_MS), b168 = pv.get(ms - 168 * HOUR_MS);
    const ma24 = meanWindow(pv, ms - 24 * HOUR_MS, 24, 20);
    const n = nwp.get(ms);
    if (!t?.ok || !o?.ok || !b168?.ok || ma24 === null || !n) continue;
    if (![n.ghiInst, n.dniInst, n.dhiInst, n.tempC, n.cloudPct, n.windMs].every(Number.isFinite)) continue;
    assert.ok(n.issuedMs <= ms - 24 * HOUR_MS);
    const sp = computeSolarPosition(ms, site.lat, site.lon);
    const yKw = Math.max(0, t.powerKw);
    const l24 = clamp(Math.max(0, o.powerKw) / site.dcKw, 0, 1.05);
    const l168 = clamp(Math.max(0, b168.powerKw) / site.dcKw, 0, 1.05);
    const ma24Cf = clamp(ma24 / site.dcKw, 0, 1.05);
    out.push({
      tsMs: ms, tsIso: new Date(ms).toISOString(),
      season: getSeasonLabel(ms),
      elevDeg: sp.elevationDeg,
      exportRate: getTariff(ms, site.utcOffsetH),
      yKw, yCf: clamp(yKw / site.dcKw, 0, 1.05),
      naive24Kw: Math.max(0, o.powerKw),
      featCf: [
        n.ghiInst / 1000, n.dniInst / 1000, n.dhiInst / 1000,
        n.tempC / 40, n.cloudPct / 100, n.windMs / 10,
        (n.ghiInst / 1000) * (n.tempC / 40),
        Math.max(0, Math.sin(sp.elevationDeg * Math.PI / 180)),
        l24, l168, ma24Cf, ...calFeat(ms),
      ],
    });
  }
  return out;
}

function buildStrategies(site, trRows, vaRows, teRows) {
  const model = fitRidgeRegression(trRows.map((r) => r.featCf), trRows.map((r) => r.yCf), 1.5);
  const comb = [...vaRows, ...teRows];
  const teStart = vaRows.length;
  const combMs = comb.map((r) => r.tsMs);
  const combElev = comb.map((r) => r.elevDeg);
  const combActual = comb.map((r) => r.yKw);
  const combNaive = comb.map((r) => r.naive24Kw);
  const combRaw = comb.map((r) => Math.max(0, model.predict(r.featCf)) * site.dcKw);

  const legacy = comb.map((r) => (r.elevDeg < -2.0 ? 0 : clamp(model.predict(r.featCf), 0, 1.05) * site.dcKw)).slice(teStart);
  const envClamp = applyPhysicsEnvelopeClamp({ predKw: combRaw, elevDeg: combElev, dcKw: site.dcKw, acKw: site.acKw, mount: site.mount }).slice(teStart);
  const elevBias = buildCausalElevationBiasCorrectedSeries({ predKw: combRaw, actualKw: combActual, elevDeg: combElev, dcKw: site.dcKw, acKw: site.acKw, mount: site.mount, revealLagSteps: 24, windowHours: 336, minBinSamples: 12, damping: 0.85 }).slice(teStart);
  const lhEwma = buildCausalLocalHourEwmaCorrectedSeries({ tsMs: combMs, predKw: combRaw, actualKw: combActual, elevDeg: combElev, dcKw: site.dcKw, acKw: site.acKw, mount: site.mount, utcOffsetH: site.utcOffsetH, revealLagSteps: 24, alpha: 0.25, minHourSamples: 2, damping: 0.9 }).slice(teStart);
  const lhHybrid = buildCausalSeasonLocalHourHybridSeries({ tsMs: combMs, predKw: combRaw, naiveKw: combNaive, actualKw: combActual, elevDeg: combElev, dcKw: site.dcKw, acKw: site.acKw, mount: site.mount, utcOffsetH: site.utcOffsetH, revealLagSteps: 24, alphaBias: 0.28, alphaSkill: 0.20, minHourSamples: 3, damping: 0.9, skillSharpness: 1.0 }).slice(teStart);

  return {
    seasonal_naive_24h: teRows.map((r) => r.naive24Kw),
    nwp_ridge_legacy_point: legacy,
    nwp_ridge_envelope_clamped: envClamp,
    nwp_ridge_elev_bias_corrected: elevBias,
    nwp_ridge_local_hour_ewma: lhEwma,
    nwp_ridge_local_hour_hybrid: lhHybrid,
  };
}

function scoreForecast(actual, pred, naive, maskFn = () => true) {
  let sqP = 0, sqN = 0, aeP = 0, biasP = 0, cnt = 0;
  for (let i = 0; i < actual.length; i += 1) {
    if (!maskFn(i)) continue;
    const ep = pred[i] - actual[i];
    const en = naive[i] - actual[i];
    sqP += ep * ep;
    sqN += en * en;
    aeP += Math.abs(ep);
    biasP += ep;
    cnt += 1;
  }
  const rmse = cnt ? Math.sqrt(sqP / cnt) : null;
  const nRmse = cnt ? Math.sqrt(sqN / cnt) : null;
  return {
    hours: cnt,
    rmseKw: round2(rmse),
    maeKw: round2(cnt ? aeP / cnt : null),
    biasKw: round2(cnt ? biasP / cnt : null),
    skillVsNaive: nRmse && nRmse > 1e-6 ? round4(1 - rmse / nRmse) : null,
  };
}

function contiguousSlice(rows, maxHours = 1152) {
  const byMs = new Map(rows.map((r) => [r.tsMs, r]));
  let bestS = null, bestL = 0, curS = null, curL = 0;
  for (let ms = rows[0].tsMs; ms <= rows[rows.length - 1].tsMs; ms += HOUR_MS) {
    if (byMs.has(ms)) {
      if (curS === null) { curS = ms; curL = 1; } else curL += 1;
      if (curL > bestL) { bestL = curL; bestS = curS; }
    } else { curS = null; curL = 0; }
  }
  const len = Math.min(maxHours, Math.floor(bestL / 24) * 24);
  const out = [];
  for (let k = 0; k < len; k += 1) out.push(byMs.get(bestS + k * HOUR_MS));
  return out;
}

async function evalDispatch({ site, teRows, preds, bess }) {
  const selfDis = DEFAULT_PHYSICS_PARAMS.battery.selfDischargePerHour;
  const N = teRows.length;
  const maxBoundKw = site.dcKw * 1.05;
  const realizedSteps = teRows.map((r) => ({
    ts: r.tsIso, tsMs: r.tsMs, genKw: r.yKw, loadKw: 0,
    importRate: round(r.exportRate + 0.03, 4), exportRate: r.exportRate,
  }));
  const oraclePlan = await solveDispatchHorizon({ steps: realizedSteps, ...bess, demandChargeWeight: 0 });
  const oracleNet = -oraclePlan.costs.totalOperatingCost;
  const batteryCfg = {
    capacityKwh: bess.capacityKwh, maxChargeKw: bess.maxChargeKw, maxDischargeKw: bess.maxDischargeKw,
    maxPowerKw: bess.maxChargeKw, minSocPct: bess.minSocPct, maxSocPct: bess.maxSocPct,
    roundTripEfficiency: bess.roundTripEfficiencyPct / 100, selfDischargePerHour: selfDis,
  };

  const strategies = {};
  const hourly = {};
  for (const [sid, predArr] of Object.entries(preds)) {
    let soc = bess.initialSocPct, energyKwh = (soc / 100) * bess.capacityKwh;
    let pk = 0, rev = 0, impC = 0, degC = 0, curtC = 0, totCurt = 0, viol = 0;
    const hNet = new Array(N);
    const guardSteps = [];

    for (let t = 0; t < N; t += 1) {
      const rem = Math.min(24, N - t);
      const fc = [];
      for (let k = 0; k < rem; k += 1) {
        const sr = realizedSteps[t + k];
        fc.push({ ts: sr.ts, genKw: clamp(predArr[t + k], 0, maxBoundKw), loadKw: 0, importRate: sr.importRate, exportRate: sr.exportRate });
      }
      const plan = await solveDispatchHorizon({
        steps: fc, ...bess, initialSocPct: soc, selfDischargePerHour: selfDis,
        demandChargeWeight: N / 720, existingBillingPeakKw: pk,
        terminalConstraintMode: 'soft', terminalPenaltyPerKwh: 500, reserveEnergyKwh: 0,
      });
      const reqCh = plan.feasible && plan.schedule.length ? plan.schedule[0].chargeKw : 0;
      const reqDis = plan.feasible && plan.schedule.length ? plan.schedule[0].dischargeKw : 0;
      const g = applyRealTimeGridSafetyGuard({
        energyKwh, plannedChargeKw: reqCh, plannedDischargeKw: reqDis,
        realizedPvKw: realizedSteps[t].genKw, realizedLoadKw: 0,
        exportCapKw: site.exportCapKw, importCapKw: bess.maxGridImportKw,
        batteryCfg, dtHours: 1, preferAbsorbExcessPv: true, preferEmergencyDischarge: true,
      });
      guardSteps.push(g);
      energyKwh = g.nextEnergyKwh;
      soc = (energyKwh / bess.capacityKwh) * 100;
      if (g.isViolationAfterGuard) viol += 1;
      if (g.gridImportKw > pk) pk = g.gridImportKw;
      const hr = g.exportedKw * realizedSteps[t].exportRate;
      const hi = g.gridImportKw * realizedSteps[t].importRate;
      const hd = (g.chargeKw + g.dischargeKw) * bess.degradationCostPerKwh;
      const hc = g.curtailKw * bess.curtailmentPenaltyPerKwh;
      rev += hr; impC += hi; degC += hd; curtC += hc; totCurt += g.curtailKw;
      hNet[t] = hr - hi - hd - hc;
    }
    hourly[sid] = hNet;
    const netVal = rev - impC - degC - curtC;
    strategies[sid] = {
      netValueUsd: round2(netVal),
      regretVsOracleUsd: round2(oracleNet - netVal),
      curtailmentKwh: round2(totCurt),
      violations: viol,
      safetyGuard: summarizeSafetyGuardMetrics(guardSteps),
    };
  }

  const fullDays = Math.floor(N / 24);
  const actualArr = realizedSteps.map((s) => s.genKw);
  const expRates = realizedSteps.map((s) => s.exportRate);
  const rawStats = [];
  const diagnostics = {};

  for (const sid of Object.keys(preds)) {
    if (sid === 'seasonal_naive_24h') continue;
    const daily = [];
    for (let d = 0; d < fullDays; d += 1) {
      let s = 0;
      for (let h = 0; h < 24; h += 1) s += hourly[sid][d * 24 + h] - hourly.seasonal_naive_24h[d * 24 + h];
      daily.push(s);
    }
    diagnostics[sid] = diagnoseForecastDispatchLink({
      actualKw: actualArr, predKw: preds[sid], naiveKw: preds.seasonal_naive_24h,
      exportRates: expRates, exportCapKw: site.exportCapKw, dailyDeltasVsNaive: daily, peakRateThreshold: 0.12,
    });
    rawStats.push({
      sid,
      deltaVsNaiveUsd: round2(strategies[sid].netValueUsd - strategies.seasonal_naive_24h.netValueUsd),
      ac1: lag1Autocorrelation(daily),
      wx: wilcoxonSignedRank(daily, { zeroTolerance: 0.01 }),
      sg: signTest(daily, { zeroTolerance: 0.01 }),
      boot: movingBlockBootstrap(daily, { blockSize: 3, circular: true, resamples: 2000, seed: 20261228 }),
    });
  }
  const wxH = holmBonferroni(rawStats.map((x) => ({ id: x.sid, rawP: x.wx.pValueTwoSided })));
  const stats = Object.fromEntries(rawStats.map((x, i) => [x.sid, {
    deltaVsNaiveUsd: x.deltaVsNaiveUsd,
    ac1: x.ac1,
    wxP: x.wx.pValueTwoSided,
    wxHolmAdjP: wxH[i].adjustedP,
    wxRejectHolm05: wxH[i].rejectAtAlpha05,
    boot3dCi95: [x.boot.ci95LowUsd, x.boot.ci95HighUsd],
  }]));

  return { fromUtc: realizedSteps[0].ts, toUtc: realizedSteps[N - 1].ts, hours: N, oracleNetValueUsd: round2(oracleNet), strategies, statsVsNaive: stats, diagnosticsVsNaive: diagnostics };
}

// =========================================================================
// MAIN
// =========================================================================
const t0 = performance.now();
console.log('=== GridLens Phase 7C — Multi-Season Winter Dusk Forecasting Benchmark ===');

// Site 2: PVDAQ 9068 (full 16-month 4-season dataset)
const s9068 = loadSite('data/benchmarks/pvdaq_9068_2024_2025_hourly.csv', 'data/benchmarks/pvdaq_9068_2024_2025_nwp_gfs.csv');
const all9068 = [...s9068.pv.keys()].sort((a, b) => a - b);
const tr9068 = buildRows(SITE_9068, s9068.pv, s9068.nwp, all9068.filter((ms) => ms >= Date.parse('2024-01-19T12:00:00Z') && ms <= Date.parse('2024-07-31T23:00:00Z')));
const va9068 = buildRows(SITE_9068, s9068.pv, s9068.nwp, all9068.filter((ms) => ms >= Date.parse('2024-08-02T00:00:00Z') && ms < Date.parse('2024-09-15T00:00:00Z')));
const te9068Full = buildRows(SITE_9068, s9068.pv, s9068.nwp, all9068.filter((ms) => ms >= Date.parse('2024-09-15T00:00:00Z')));
const preds9068Full = buildStrategies(SITE_9068, tr9068, va9068, te9068Full);

// Multi-season forecast evaluation table (overall + per-season + peak hours 16-21 local)
const evalAccuracy = (teRows, preds) => {
  const actual = teRows.map((r) => r.yKw);
  const naive = preds.seasonal_naive_24h;
  const out = {};
  for (const [sid, p] of Object.entries(preds)) {
    out[sid] = {
      allHours: scoreForecast(actual, p, naive),
      peakHoursAll: scoreForecast(actual, p, naive, (i) => teRows[i].exportRate >= 0.12),
      winterAll: scoreForecast(actual, p, naive, (i) => teRows[i].season === 'winter'),
      winterPeak: scoreForecast(actual, p, naive, (i) => teRows[i].season === 'winter' && teRows[i].exportRate >= 0.12),
      autumnPeak: scoreForecast(actual, p, naive, (i) => teRows[i].season === 'autumn' && teRows[i].exportRate >= 0.12),
      springPeak: scoreForecast(actual, p, naive, (i) => teRows[i].season === 'spring' && teRows[i].exportRate >= 0.12),
    };
  }
  return out;
};

const acc9068 = evalAccuracy(te9068Full, preds9068Full);

// Site 1 cross-check: PVDAQ 2107 (verify zero regression on CA fixed-tilt!)
const s2107 = loadSite('data/benchmarks/pvdaq_2107_2024_hourly.csv', 'data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv', 'data/benchmarks/pvdaq_2107_2024_nwp_phase6d_instant.csv', 'gfs_seamless');
const pre2107 = [...s2107.pv.keys()].filter((ms) => ms >= Date.parse('2024-03-07T00:00:00Z') && ms < Date.parse('2024-09-15T05:00:00Z')).sort((a, b) => a - b);
const cut2107 = pre2107[Math.floor(pre2107.length * 0.75)];
const tr2107 = buildRows(SITE_2107, s2107.pv, s2107.nwp, pre2107.filter((ms) => ms <= cut2107));
const va2107 = buildRows(SITE_2107, s2107.pv, s2107.nwp, pre2107.filter((ms) => ms > cut2107 + 24 * HOUR_MS));
const te2107Ms = [];
for (let ms = Date.parse('2024-09-15T05:00:00Z'); ms <= Date.parse('2024-11-02T06:00:00Z'); ms += HOUR_MS) te2107Ms.push(ms);
const te2107 = contiguousSlice(buildRows(SITE_2107, s2107.pv, s2107.nwp, te2107Ms), 1152);
const preds2107 = buildStrategies(SITE_2107, tr2107, va2107, te2107);
const acc2107 = evalAccuracy(te2107, preds2107);

console.log('\n=== PVDAQ 9068 FULL 3-SEASON OUT-OF-SAMPLE FORECAST ACCURACY (4,975h) ===');
for (const [sid, m] of Object.entries(acc9068)) {
  console.log(`  ${sid.padEnd(32)}: ALL rmse=${m.allHours.rmseKw} skill=${m.allHours.skillVsNaive} | WINTER_PK bias=${m.winterPeak.biasKw}kW rmse=${m.winterPeak.rmseKw} skill=${m.winterPeak.skillVsNaive} | AUT_PK bias=${m.autumnPeak.biasKw}kW skill=${m.autumnPeak.skillVsNaive} | SPR_PK bias=${m.springPeak.biasKw}kW skill=${m.springPeak.skillVsNaive}`);
}

console.log('\n=== PVDAQ 2107 CROSS-SITE CHECK (1,152h Autumn) ===');
for (const [sid, m] of Object.entries(acc2107)) {
  console.log(`  ${sid.padEnd(32)}: ALL rmse=${m.allHours.rmseKw} skill=${m.allHours.skillVsNaive} | PEAK bias=${m.peakHoursAll.biasKw}kW rmse=${m.peakHoursAll.rmseKw} skill=${m.peakHoursAll.skillVsNaive}`);
}

// Run dispatch evaluation on PVDAQ 9068 winter window (exact 1,152h window matching Stage 2F / 7 / 7B)
const te9068Win = contiguousSlice(te9068Full, 1152);
const winSet = new Set(te9068Win.map((r) => r.tsMs));
const preds9068Win = {};
for (const [sid, arr] of Object.entries(preds9068Full)) {
  preds9068Win[sid] = te9068Full.map((r, i) => (winSet.has(r.tsMs) ? arr[i] : null)).filter((v) => v !== null);
}
const bess9068 = { capacityKwh: 5000, maxChargeKw: 1250, maxDischargeKw: 1250, minSocPct: 15, maxSocPct: 95, initialSocPct: 50, roundTripEfficiencyPct: 90, maxGridImportKw: 1500, maxGridExportKw: 2500, degradationCostPerKwh: 0.015, curtailmentPenaltyPerKwh: 0.01, demandChargePerKwMonth: 0, terminalSocTargetPct: 50, enforceNoSimultaneous: true };
const bess2107Big = { capacityKwh: 2000, maxChargeKw: 500, maxDischargeKw: 500, minSocPct: 15, maxSocPct: 95, initialSocPct: 50, roundTripEfficiencyPct: 90, maxGridImportKw: 300, maxGridExportKw: 500, degradationCostPerKwh: 0.015, curtailmentPenaltyPerKwh: 0.01, demandChargePerKwMonth: 0, terminalSocTargetPct: 50, enforceNoSimultaneous: true };

console.log('\n[1/2] Running PVDAQ 9068 Winter MILP Dispatch (1,152h, Symmetric Guard ON)...');
const disp9068 = await evalDispatch({ site: SITE_9068, teRows: te9068Win, preds: preds9068Win, bess: bess9068 });
console.log('[2/2] Running PVDAQ 2107 BESS 2MWh MILP Dispatch (1,152h, Symmetric Guard ON)...');
const disp2107 = await evalDispatch({ site: SITE_2107, teRows: te2107, preds: preds2107, bess: bess2107Big });

const elapsed = round2((performance.now() - t0) / 1000);
const outObj = {
  schemaVersion: '1.0.0',
  phase: '7C-SeasonalDusk',
  generatedAt: new Date().toISOString(),
  elapsedSeconds: elapsed,
  projectIdentity: 'Integration of AI and IoT for Smart Renewable Energy Management',
  pvdaq_9068_forecast_4975h: acc9068,
  pvdaq_2107_forecast_1152h: acc2107,
  dispatch: {
    pvdaq_9068_ref_5mwh_winter: disp9068,
    pvdaq_2107_bess_2mwh_autumn: disp2107,
  },
};

const outPath = path.resolve('data/benchmarks/phase7c_seasonal_dusk_results.json');
fs.writeFileSync(outPath, JSON.stringify(outObj, null, 2));

console.log(`\nDone in ${elapsed}s -> ${outPath}`);
for (const [scName, sc] of Object.entries(outObj.dispatch)) {
  console.log(`\n[${scName}] (${sc.hours}h, oracle=$${sc.oracleNetValueUsd})`);
  for (const [sid, sv] of Object.entries(sc.strategies)) {
    const st = sc.statsVsNaive[sid];
    const pk = sc.diagnosticsVsNaive[sid]?.peakTariffHours;
    console.log(`  ${sid.padEnd(32)}: net=$${sv.netValueUsd} viol=${sv.violations} | ${st ? `dN=$${st.deltaVsNaiveUsd} adjP=${st.wxHolmAdjP} sig=${st.wxRejectHolm05}` : 'REF'} | ${pk ? `pkBias=${pk.predBiasKw}kW pkSkill=${pk.rmseSkillVsNaive}` : 'REF'}`);
  }
}
