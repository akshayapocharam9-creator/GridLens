/**
 * GridLens Phase 8B — Adaptive Conformal Intervals (ACI, 24h Causal Lag) on
 * Phase 8 Ridge+GBR Ensemble & Guarded Symmetric MILP Dispatch Validation.
 *
 * Evaluates BOTH real-world solar installations:
 *   1. NREL PVDAQ 2107 (CA fixed 25°S, 893 kW DC, 2 MWh / 500 kW BESS, 300/500 kW caps)
 *   2. NREL PVDAQ 9068 (CO 1-axis tracker, 4,738 kW DC, 5 MWh / 1.25 MW BESS, 1.5/2.5 MW caps)
 *
 * Strictly preserves all Phase 7–8 benchmark artifacts byte-for-byte.
 * Output: data/benchmarks/phase8b_aci_dispatch_results.json
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clamp, DEFAULT_PHYSICS_PARAMS, round } from '../backend/src/services/physics.js';
import { computeSolarPosition } from '../backend/src/services/solarPhysics.js';
import { classifyCausalForecastRegime } from '../backend/src/services/solarRegimes.js';
import { fitMultiModelHorizonSuite } from '../backend/src/services/advancedForecasting.js';
import { runAdaptiveConformalInference, runStaticConformal } from '../backend/src/services/adaptiveCalibration.js';
import { applyRealTimeGridSafetyGuard, summarizeSafetyGuardMetrics } from '../backend/src/services/dispatchSafety.js';
import { buildCausalLocalHourEwmaCorrectedSeries } from '../backend/src/services/seasonalDuskCalibration.js';
import { solveDispatchHorizon } from '../backend/src/services/lpOptimizer.js';
import { holmBonferroni, lag1Autocorrelation, movingBlockBootstrap, wilcoxonSignedRank } from './lib/stage2c_r1_stats_lib.js';

const HOUR_MS = 3_600_000;
const SITE_2107 = { id: 'pvdaq_2107', lat: 38.996306, lon: -122.134111, dcKw: 893.0, acKw: 704.8, exportCapKw: 500, utcOffsetH: -7, mount: 'fixed_25S' };
const SITE_9068 = { id: 'pvdaq_9068', lat: 40.3864, lon: -104.5512, dcKw: 4738.0, acKw: 3820.0, exportCapKw: 2500, utcOffsetH: -7, mount: 'single_axis_tracker' };
const BESS_2107 = { capacityKwh: 2000, maxChargeKw: 500, maxDischargeKw: 500, minSocPct: 15, maxSocPct: 95, initialSocPct: 50, roundTripEfficiencyPct: 90, maxGridImportKw: 300, maxGridExportKw: 500, degradationCostPerKwh: 0.015, curtailmentPenaltyPerKwh: 0.01, demandChargePerKwMonth: 0, terminalSocTargetPct: 50, enforceNoSimultaneous: true };
const BESS_9068 = { capacityKwh: 5000, maxChargeKw: 1250, maxDischargeKw: 1250, minSocPct: 15, maxSocPct: 95, initialSocPct: 50, roundTripEfficiencyPct: 90, maxGridImportKw: 1500, maxGridExportKw: 2500, degradationCostPerKwh: 0.015, curtailmentPenaltyPerKwh: 0.01, demandChargePerKwMonth: 0, terminalSocTargetPct: 50, enforceNoSimultaneous: true };

const round2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
const loadCsv = (p) => {
  const lines = fs.readFileSync(path.resolve(p), 'utf8').trim().split(/\r?\n/);
  const hdr = lines[0].split(',');
  return lines.slice(1).map((l) => {
    const v = l.split(',');
    const o = {};
    hdr.forEach((h, i) => { o[h] = v[i] ?? ''; });
    return o;
  });
};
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
  for (const r of loadCsv(pvFile)) pv.set(Date.parse(r.ts), { powerKw: toNum(r.power_kw), ok: r.is_complete_hour === '1' });
  const nwp = new Map();
  for (const r of loadCsv(nwpFile)) {
    if (modelFilter && r.model !== modelFilter) continue;
    nwp.set(Date.parse(r.valid_at), {
      issuedMs: Date.parse(r.issued_at), ghi: toNum(r.ghi_instant_wm2), dni: toNum(r.dni_instant_wm2),
      dhi: toNum(r.dhi_instant_wm2), temp: toNum(r.ambient_temp_c), cloud: toNum(r.cloud_cover_pct), wind: toNum(r.wind_speed_10m_ms),
    });
  }
  if (extraFile) {
    for (const r of loadCsv(extraFile)) {
      if (modelFilter && r.model !== modelFilter) continue;
      const c = nwp.get(Date.parse(r.valid_at));
      if (c) { c.dni = toNum(r.dni_instant_wm2); c.dhi = toNum(r.dhi_instant_wm2); }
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
    if (![n.ghi, n.dni, n.dhi, n.temp, n.cloud, n.wind].every(Number.isFinite)) continue;
    assert.ok(n.issuedMs <= ms - 24 * HOUR_MS);
    const sp = computeSolarPosition(ms, site.lat, site.lon);
    const yKw = Math.max(0, t.powerKw);
    const l24 = clamp(Math.max(0, o.powerKw) / site.dcKw, 0, 1.05);
    const l168 = clamp(Math.max(0, b168.powerKw) / site.dcKw, 0, 1.05);
    const ma24Cf = clamp(ma24 / site.dcKw, 0, 1.05);
    const lh = (new Date(ms).getUTCHours() + site.utcOffsetH + 24) % 24;
    const reg = classifyCausalForecastRegime({
      forecastGhiWm2: n.ghi, forecastPoaWm2: n.ghi, forecastCloudCoverPct: n.cloud,
      forecastBaseAcKw: l24 * site.dcKw, solarPos: sp, ratedDcKw: site.dcKw, exportCapKw: site.exportCapKw, localHour: lh,
    });
    out.push({
      tsMs: ms, tsIso: new Date(ms).toISOString(), elevDeg: sp.elevationDeg, bucket: reg.routingBucket,
      exportRate: getTariff(ms, site.utcOffsetH), yKw, naive24Kw: Math.max(0, o.powerKw),
      feat: [
        n.ghi / 1000, n.dni / 1000, n.dhi / 1000, n.temp / 40, n.cloud / 100, n.wind / 10,
        (n.ghi / 1000) * (n.temp / 40), Math.max(0, Math.sin(sp.elevationDeg * Math.PI / 180)),
        l24, l168, ma24Cf, ...calFeat(ms),
      ],
    });
  }
  return out;
}

function longestContiguous(rows, maxHours = 1152) {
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

function evalCalibrationSuite(site, trRows, vaRows, teRows) {
  const suite = fitMultiModelHorizonSuite(
    trRows.map((r) => r.feat), trRows.map((r) => r.yKw),
    vaRows.map((r) => r.feat), vaRows.map((r) => r.yKw),
    { lambda: 1.5, gbrTrees: 40 }
  );
  const nc = (p, e) => (e < -0.5 ? 0 : clamp(p, 0, site.acKw));

  const mkStream = (rows, fn) => rows.map((r) => ({ tsMs: r.tsMs, bucket: r.bucket, pred: nc(fn(r), r.elevDeg), y: r.yKw }));

  const valRidge = mkStream(vaRows, (r) => suite.ridge.predict(r.feat));
  const teRidge = mkStream(teRows, (r) => suite.ridge.predict(r.feat));
  const valGbr = mkStream(vaRows, (r) => suite.gbr.predict(r.feat));
  const teGbr = mkStream(teRows, (r) => suite.gbr.predict(r.feat));
  const ensFn = (r) => suite.wGbr * suite.gbr.predict(r.feat) + (1 - suite.wGbr) * suite.ridge.predict(r.feat);
  const valEns = mkStream(vaRows, ensFn);
  const teEns = mkStream(teRows, ensFn);

  // Also test ensemble + causal local-hour EWMA seasonal dusk de-biasing (Phase 7C + Phase 8!)
  const comb = [...vaRows, ...teRows];
  const combEns = comb.map((r) => nc(ensFn(r), r.elevDeg));
  const combEnsEwma = buildCausalLocalHourEwmaCorrectedSeries({
    tsMs: comb.map((r) => r.tsMs), predKw: combEns, actualKw: comb.map((r) => r.yKw),
    elevDeg: comb.map((r) => r.elevDeg), dcKw: site.dcKw, acKw: site.acKw, mount: site.mount,
    utcOffsetH: site.utcOffsetH, revealLagSteps: 24, alpha: 0.25, minHourSamples: 2, damping: 0.9,
  });
  const valEnsEwma = comb.slice(0, vaRows.length).map((r, i) => ({ tsMs: r.tsMs, bucket: r.bucket, pred: combEnsEwma[i], y: r.yKw }));
  const teEnsEwma = comb.slice(vaRows.length).map((r, i) => ({ tsMs: r.tsMs, bucket: r.bucket, pred: combEnsEwma[vaRows.length + i], y: r.yKw }));

  const scoreCal = (label, vS, tS) => {
    const valErrs = vS.filter((r) => r.bucket !== 'night').map((r) => Math.abs(r.y - r.pred));
    const stat = runStaticConformal({ valDaylightAbsErrs: valErrs, testStream: tS, coverageTarget: 0.90, minBound: 0, maxBound: site.acKw });
    const aci = runAdaptiveConformalInference({ historyStream: vS, testStream: tS, windowHours: 336, revealLagSteps: 24, coverageTarget: 0.90, gamma: 0.02, minBound: 0, maxBound: site.acKw });
    return {
      model: label,
      rmseKw: round2(Math.sqrt(tS.reduce((s, r) => s + (r.pred - r.y) ** 2, 0) / tS.length)),
      maeKw: round2(tS.reduce((s, r) => s + Math.abs(r.pred - r.y), 0) / tS.length),
      staticConformal: {
        daylightPicp: stat.metrics.daylight.picp,
        overallPicp: stat.metrics.overall.picp,
        meanWidthKw: stat.metrics.daylight.meanWidthKw,
        winklerScoreKw: stat.metrics.daylight.winklerScoreKw,
        meetsTargetWithin3pp: stat.metrics.meetsTargetWithin3ppDaylight,
        verdict: stat.metrics.honestCoverageLabel,
      },
      aci24hLag: {
        daylightPicp: aci.metrics.daylight.picp,
        overallPicp: aci.metrics.overall.picp,
        meanWidthKw: aci.metrics.daylight.meanWidthKw,
        winklerScoreKw: aci.metrics.daylight.winklerScoreKw,
        meetsTargetWithin3pp: aci.metrics.meetsTargetWithin3ppDaylight,
        verdict: aci.metrics.honestCoverageLabel,
        finalAlphaT: aci.finalAlphaT,
        meanAlphaT: aci.meanAlphaT,
        byMonthDaylightPicp: Object.fromEntries(
          Object.entries(aci.metrics.byMonth).map(([m, v]) => [m, v.picp])
        ),
      },
    };
  };

  return {
    wGbr: suite.wGbr,
    calibration: {
      ridge_direct: scoreCal('ridge_direct', valRidge, teRidge),
      gbr_direct: scoreCal('gbr_direct', valGbr, teGbr),
      ensemble_ridge_gbr: scoreCal('ensemble_ridge_gbr', valEns, teEns),
      ensemble_local_hour_ewma: scoreCal('ensemble_local_hour_ewma', valEnsEwma, teEnsEwma),
    },
    streamsByMs: {
      seasonal_naive_24h: new Map(teRows.map((r) => [r.tsMs, r.naive24Kw])),
      ridge_direct: new Map(teRidge.map((r) => [r.tsMs, r.pred])),
      gbr_direct: new Map(teGbr.map((r) => [r.tsMs, r.pred])),
      ensemble_ridge_gbr: new Map(teEns.map((r) => [r.tsMs, r.pred])),
      ensemble_local_hour_ewma: new Map(teEnsEwma.map((r) => [r.tsMs, r.pred])),
    },
  };
}

async function runGuardedDispatch({ site, bess, rows, streamsByMs }) {
  const selfDis = DEFAULT_PHYSICS_PARAMS.battery.selfDischargePerHour;
  const N = rows.length;
  const maxBoundKw = site.dcKw * 1.05;
  const realizedSteps = rows.map((r) => ({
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
  const sids = ['seasonal_naive_24h', 'ridge_direct', 'gbr_direct', 'ensemble_ridge_gbr', 'ensemble_local_hour_ewma'];

  for (const sid of sids) {
    const pArr = rows.map((r) => streamsByMs[sid].get(r.tsMs));
    let soc = bess.initialSocPct, energyKwh = (soc / 100) * bess.capacityKwh;
    let pk = 0, rev = 0, impC = 0, degC = 0, curtC = 0, totCurt = 0, viol = 0;
    const hNet = new Array(N);
    const guardSteps = [];

    for (let t = 0; t < N; t += 1) {
      const rem = Math.min(24, N - t);
      const fc = [];
      for (let k = 0; k < rem; k += 1) {
        const sr = realizedSteps[t + k];
        fc.push({ ts: sr.ts, genKw: clamp(pArr[t + k], 0, maxBoundKw), loadKw: 0, importRate: sr.importRate, exportRate: sr.exportRate });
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
  const comparisons = [];
  for (const sid of sids.slice(1)) {
    const daily = [];
    for (let d = 0; d < fullDays; d += 1) {
      let s = 0;
      for (let h = 0; h < 24; h += 1) s += hourly[sid][d * 24 + h] - hourly.seasonal_naive_24h[d * 24 + h];
      daily.push(s);
    }
    const wx = wilcoxonSignedRank(daily, { zeroTolerance: 0.01 });
    const boot = movingBlockBootstrap(daily, { blockSize: 3, circular: true, resamples: 2000, seed: 20261228 });
    comparisons.push({
      siteId: site.id,
      strategyId: sid,
      deltaVsNaiveUsd: round2(strategies[sid].netValueUsd - strategies.seasonal_naive_24h.netValueUsd),
      ac1: lag1Autocorrelation(daily),
      rawWxP: wx.pValueTwoSided,
      boot3dCi95: [boot.ci95LowUsd, boot.ci95HighUsd],
    });
  }

  return {
    siteId: site.id,
    fromUtc: realizedSteps[0].ts,
    toUtc: realizedSteps[N - 1].ts,
    hours: N,
    pairedDays: fullDays,
    oracleNetValueUsd: round2(oracleNet),
    strategies,
    comparisons,
  };
}

// =========================================================================
// MAIN
// =========================================================================
const argSite = (() => { const i = process.argv.indexOf('--site'); return i >= 0 ? process.argv[i + 1] : null; })();
const argOut = (() => { const i = process.argv.indexOf('--out'); return i >= 0 ? process.argv[i + 1] : null; })();

const run2107 = async () => {
  const s = loadSite('data/benchmarks/pvdaq_2107_2024_hourly.csv', 'data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv', 'data/benchmarks/pvdaq_2107_2024_nwp_phase6d_instant.csv', 'gfs_seamless');
  const pre = [...s.pv.keys()].filter((ms) => ms >= Date.parse('2024-03-07T00:00:00Z') && ms < Date.parse('2024-09-15T05:00:00Z')).sort((a, b) => a - b);
  const cut = pre[Math.floor(pre.length * 0.75)];
  const tr = buildRows(SITE_2107, s.pv, s.nwp, pre.filter((ms) => ms <= cut));
  const va = buildRows(SITE_2107, s.pv, s.nwp, pre.filter((ms) => ms > cut + 24 * HOUR_MS));
  const teMs = [];
  for (let ms = Date.parse('2024-09-15T05:00:00Z'); ms <= Date.parse('2024-11-02T06:00:00Z'); ms += HOUR_MS) teMs.push(ms);
  const teAll = buildRows(SITE_2107, s.pv, s.nwp, teMs);
  const teDisp = longestContiguous(teAll, 1152);
  const cal = evalCalibrationSuite(SITE_2107, tr, va, teAll);
  const disp = await runGuardedDispatch({ site: SITE_2107, bess: BESS_2107, rows: teDisp, streamsByMs: cal.streamsByMs });
  return { siteId: SITE_2107.id, wGbr: cal.wGbr, testHoursCalibration: teAll.length, calibration: cal.calibration, dispatch: disp };
};

const run9068 = async () => {
  const s = loadSite('data/benchmarks/pvdaq_9068_2024_2025_hourly.csv', 'data/benchmarks/pvdaq_9068_2024_2025_nwp_gfs.csv');
  const all = [...s.pv.keys()].sort((a, b) => a - b);
  const tr = buildRows(SITE_9068, s.pv, s.nwp, all.filter((ms) => ms >= Date.parse('2024-01-19T12:00:00Z') && ms <= Date.parse('2024-07-31T23:00:00Z')));
  const va = buildRows(SITE_9068, s.pv, s.nwp, all.filter((ms) => ms >= Date.parse('2024-08-02T00:00:00Z') && ms < Date.parse('2024-09-15T00:00:00Z')));
  const teAll = buildRows(SITE_9068, s.pv, s.nwp, all.filter((ms) => ms >= Date.parse('2024-09-15T00:00:00Z')));
  const teDisp = longestContiguous(teAll, 1152);
  const cal = evalCalibrationSuite(SITE_9068, tr, va, teAll);
  const disp = await runGuardedDispatch({ site: SITE_9068, bess: BESS_9068, rows: teDisp, streamsByMs: cal.streamsByMs });
  return { siteId: SITE_9068.id, wGbr: cal.wGbr, testHoursCalibration: teAll.length, calibration: cal.calibration, dispatch: disp };
};

const t0 = performance.now();
const sites = {};
if (!argSite || argSite === 'pvdaq_2107') { console.log('-> Running pvdaq_2107...'); sites.pvdaq_2107 = await run2107(); }
if (!argSite || argSite === 'pvdaq_9068') { console.log('-> Running pvdaq_9068...'); sites.pvdaq_9068 = await run9068(); }

if (!argSite) {
  const allComps = Object.values(sites).flatMap((s) => s.dispatch.comparisons);
  const h = holmBonferroni(allComps.map((c) => ({ id: `${c.siteId}:${c.strategyId}`, rawP: c.rawWxP })));
  allComps.forEach((c, i) => { c.globalHolm8AdjP = h[i].adjustedP; c.globalHolm8Sig05 = h[i].rejectAtAlpha05; });
}

const out = {
  schemaVersion: '1.0.0',
  phase: '8B-ACI-GuardedDispatch',
  generatedAt: new Date().toISOString(),
  elapsedSeconds: round2((performance.now() - t0) / 1000),
  projectIdentity: 'INTEGRATION OF AI AND IoT FOR SMART RENEWABLE ENERGY MANAGEMENT',
  autoPromoted: false,
  sites,
};
const outPath = path.resolve(argOut || 'data/benchmarks/phase8b_aci_dispatch_results.json');
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
console.log(`Done in ${out.elapsedSeconds}s -> ${outPath}`);
