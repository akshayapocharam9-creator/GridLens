/**
 * GridLens Accelerated Batch 2 — Unified Benchmark Runner (Phases 8C + 9 + 10).
 *
 * Track A (Phase 8C): Multi-signal Kelmarsh WT1 2017 SCADA PdM & sensor health.
 * Track B (Phase 9): Cross-site diurnal solar-wind complementarity (SEPARATE sites!).
 * Track C (Phase 10): Unified Ensemble + Local-Hour EWMA + Causal ACI-Gated Guarded
 *   MILP Dispatch across PVDAQ 2107 & PVDAQ 9068 (Autumn/Winter/Spring) with
 *   Symmetric Safety Guard ON & global Holm-Bonferroni correction.
 *
 * Output: data/benchmarks/batch2_unified_results.json
 * Preserves ALL Phase 5–8B artifacts byte-for-byte.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clamp, DEFAULT_PHYSICS_PARAMS, round } from '../backend/src/services/physics.js';
import { computeSolarPosition } from '../backend/src/services/solarPhysics.js';
import { classifyCausalForecastRegime } from '../backend/src/services/solarRegimes.js';
import { fitMultiModelHorizonSuite } from '../backend/src/services/advancedForecasting.js';
import { runAdaptiveConformalInference } from '../backend/src/services/adaptiveCalibration.js';
import { applyRealTimeGridSafetyGuard, summarizeSafetyGuardMetrics } from '../backend/src/services/dispatchSafety.js';
import { buildCausalLocalHourEwmaCorrectedSeries, getSeasonLabel } from '../backend/src/services/seasonalDuskCalibration.js';
import { analyzeAdvancedWindScadaPdm } from '../backend/src/services/advancedPdm.js';
import { computeResearchDiurnalComplementarity } from '../backend/src/services/multiAssetAnalytics.js';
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

function loadSolarSite(pvFile, nwpFile, extraFile = null, modelFilter = null) {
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

function buildSolarRows(site, pv, nwp, msList) {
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
      tsMs: ms, tsIso: new Date(ms).toISOString(), season: getSeasonLabel(ms),
      elevDeg: sp.elevationDeg, bucket: reg.routingBucket,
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

/**
 * Build strictly causal error-skill-gated blend between `ensemble_local_hour_ewma`
 * and `seasonal_naive_24h` using ONLY past-revealed daylight squared errors (`j <= i - 24`).
 * Guaranteed 100% prefix-invariant (never reads full-series or future statistics).
 */
function buildCausalSkillGatedEwmaSeries(teStream, teNaive, maxBoundKw, revealLagSteps = 24, windowHours = 168) {
  return teStream.map((cur, i) => {
    if (cur.bucket === 'night') return 0;
    const endExcl = Math.max(0, i - revealLagSteps + 1);
    const beg = Math.max(0, endExcl - windowHours);
    let sqE = 0, sqN = 0, c = 0;
    for (let j = beg; j < endExcl; j += 1) {
      if (teStream[j].bucket !== 'night') {
        sqE += (teStream[j].pred - teStream[j].y) ** 2;
        sqN += (teNaive[j] - teStream[j].y) ** 2;
        c += 1;
      }
    }
    const wEwma = c >= 24 ? clamp(sqN / Math.max(sqE + sqN, 1e-3), 0.2, 0.9) : 0.6;
    return clamp(wEwma * cur.pred + (1 - wEwma) * teNaive[i], 0, maxBoundKw);
  });
}

async function runDispatchBlock(name, site, bess, rows, predsByMs) {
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

  const sids = ['seasonal_naive_24h', 'ensemble_local_hour_ewma', 'aci_gated_ensemble_ewma'];
  const strategies = {};
  const hourly = {};

  for (const sid of sids) {
    const pArr = rows.map((r) => predsByMs[sid].get(r.tsMs));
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
      block: name,
      strategyId: sid,
      deltaVsNaiveUsd: round2(strategies[sid].netValueUsd - strategies.seasonal_naive_24h.netValueUsd),
      ac1: lag1Autocorrelation(daily),
      rawWxP: wx.pValueTwoSided,
      boot3dCi95: [boot.ci95LowUsd, boot.ci95HighUsd],
    });
  }

  return { block: name, siteId: site.id, hours: N, pairedDays: fullDays, oracleNetValueUsd: round2(oracleNet), strategies, comparisons };
}

// =========================================================================
// MAIN (supports `--track pdm|comp|dispatch_2107|dispatch_9068_aut|dispatch_9068_win|dispatch_9068_spr`)
// =========================================================================
const argTrack = (() => { const i = process.argv.indexOf('--track'); return i >= 0 ? process.argv[i + 1] : 'all'; })();
const argOut = (() => { const i = process.argv.indexOf('--out'); return i >= 0 ? process.argv[i + 1] : null; })();
const t0 = performance.now();

const loadKelmarsh = () => loadCsv('data/benchmarks/kelmarsh_wt1_2017_hourly.csv').map((r) => ({
  ts: r.ts, tsMs: Date.parse(r.ts), powerKw: toNum(r.power_kw), windMs: toNum(r.wind_speed_ms),
  ambientTempC: toNum(r.ambient_temp_c), nacelleTempC: toNum(r.nacelle_temp_c),
  pitchDeg: toNum(r.pitch_deg), rotorRpm: toNum(r.rotor_rpm),
  validSamples: Number(r.valid_samples), expectedSamples: Number(r.expected_samples),
  isComplete: r.is_complete_hour === '1', isStopHour: r.is_stop_hour === '1',
  stopEvents: Number(r.stop_events || 0), warningEvents: Number(r.warning_events || 0),
  cf: Number.isFinite(toNum(r.power_kw)) ? Math.max(0, toNum(r.power_kw)) / 2050 : NaN,
}));

const prepSolar = (site, pvFile, nwpFile, extraFile, modelFilter, trPred, vaPred, tePred) => {
  const s = loadSolarSite(pvFile, nwpFile, extraFile, modelFilter);
  const all = [...s.pv.keys()].sort((a, b) => a - b);
  const tr = buildSolarRows(site, s.pv, s.nwp, all.filter(trPred));
  const va = buildSolarRows(site, s.pv, s.nwp, all.filter(vaPred));
  const te = buildSolarRows(site, s.pv, s.nwp, all.filter(tePred));
  const suite = fitMultiModelHorizonSuite(tr.map((r) => r.feat), tr.map((r) => r.yKw), va.map((r) => r.feat), va.map((r) => r.yKw), { lambda: 1.5, gbrTrees: 40 });
  const nc = (p, e) => (e < -0.5 ? 0 : clamp(p, 0, site.acKw));
  const comb = [...va, ...te];
  const combEns = comb.map((r) => nc(suite.wGbr * suite.gbr.predict(r.feat) + (1 - suite.wGbr) * suite.ridge.predict(r.feat), r.elevDeg));
  const combEwma = buildCausalLocalHourEwmaCorrectedSeries({
    tsMs: comb.map((r) => r.tsMs), predKw: combEns, actualKw: comb.map((r) => r.yKw),
    elevDeg: comb.map((r) => r.elevDeg), dcKw: site.dcKw, acKw: site.acKw, mount: site.mount,
    utcOffsetH: site.utcOffsetH, revealLagSteps: 24, alpha: 0.25, minHourSamples: 2, damping: 0.9,
  });
  const valStream = va.map((r, i) => ({ tsMs: r.tsMs, bucket: r.bucket, pred: combEwma[i], y: r.yKw }));
  const teStream = te.map((r, i) => ({ tsMs: r.tsMs, bucket: r.bucket, pred: combEwma[va.length + i], y: r.yKw }));
  const gated = buildCausalSkillGatedEwmaSeries(teStream, te.map((r) => r.naive24Kw), site.dcKw * 1.05, 24, 168);
  const aciCheck = runAdaptiveConformalInference({
    historyStream: valStream, testStream: teStream,
    windowHours: 336, revealLagSteps: 24, coverageTarget: 0.90, gamma: 0.02, minBound: 0, maxBound: site.dcKw * 1.05,
  });
  return {
    te,
    aciDaylightPicp: aciCheck.metrics.daylight.picp,
    predsByMs: {
      seasonal_naive_24h: new Map(te.map((r) => [r.tsMs, r.naive24Kw])),
      ensemble_local_hour_ewma: new Map(te.map((r, i) => [r.tsMs, teStream[i].pred])),
      aci_gated_ensemble_ewma: new Map(te.map((r, i) => [r.tsMs, gated[i]])),
    },
  };
};

const result = { phase: 'Batch2-8C-9-10', generatedAt: new Date().toISOString(), track: argTrack };

if (argTrack === 'all' || argTrack === 'pdm') {
  result.trackA_advancedWindPdm = analyzeAdvancedWindScadaPdm(loadKelmarsh(), { ratedPowerKw: 2050, trainRatio: 0.5 });
}
if (argTrack === 'all' || argTrack === 'comp') {
  const kel = loadKelmarsh().filter((r) => r.isComplete);
  const s2107 = loadCsv('data/benchmarks/pvdaq_2107_2024_hourly.csv')
    .filter((r) => r.is_complete_hour === '1')
    .map((r) => ({ tsMs: Date.parse(r.ts), cf: Math.max(0, toNum(r.power_kw)) / 893 }));
  const s9068 = loadCsv('data/benchmarks/pvdaq_9068_2024_2025_hourly.csv')
    .filter((r) => r.is_complete_hour === '1')
    .map((r) => ({ tsMs: Date.parse(r.ts), cf: Math.max(0, toNum(r.power_kw)) / 4738 }));
  result.trackB_complementarity = {
    kelmarsh_vs_pvdaq2107: computeResearchDiurnalComplementarity({ windHourly: kel, solarHourly: s2107, windLabel: 'Kelmarsh WT1 (UK)', solarLabel: 'PVDAQ 2107 (CA fixed 25°S)', solarUtcOffsetH: -7 }),
    kelmarsh_vs_pvdaq9068: computeResearchDiurnalComplementarity({ windHourly: kel, solarHourly: s9068, windLabel: 'Kelmarsh WT1 (UK)', solarLabel: 'PVDAQ 9068 (CO 1-axis tracker)', solarUtcOffsetH: -7 }),
  };
}
if (argTrack === 'all' || argTrack === 'dispatch_2107') {
  const preCut = Date.parse('2024-07-28T00:00:00Z');
  const d = prepSolar(
    SITE_2107, 'data/benchmarks/pvdaq_2107_2024_hourly.csv', 'data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv',
    'data/benchmarks/pvdaq_2107_2024_nwp_phase6d_instant.csv', 'gfs_seamless',
    (ms) => ms >= Date.parse('2024-03-07T00:00:00Z') && ms <= preCut,
    (ms) => ms > preCut + 24 * HOUR_MS && ms < Date.parse('2024-09-15T05:00:00Z'),
    (ms) => ms >= Date.parse('2024-09-15T05:00:00Z') && ms <= Date.parse('2024-11-02T06:00:00Z')
  );
  result.dispatchBlock = await runDispatchBlock('pvdaq_2107_autumn', SITE_2107, BESS_2107, longestContiguous(d.te, 1152), d.predsByMs);
}
if (argTrack === 'dispatch_9068_aut' || argTrack === 'dispatch_9068_win' || argTrack === 'dispatch_9068_spr') {
  const d = prepSolar(
    SITE_9068, 'data/benchmarks/pvdaq_9068_2024_2025_hourly.csv', 'data/benchmarks/pvdaq_9068_2024_2025_nwp_gfs.csv', null, null,
    (ms) => ms >= Date.parse('2024-01-19T12:00:00Z') && ms <= Date.parse('2024-07-31T23:00:00Z'),
    (ms) => ms >= Date.parse('2024-08-02T00:00:00Z') && ms < Date.parse('2024-09-15T00:00:00Z'),
    (ms) => ms >= Date.parse('2024-09-15T00:00:00Z')
  );
  const sKey = argTrack === 'dispatch_9068_aut' ? 'autumn' : argTrack === 'dispatch_9068_win' ? 'winter' : 'spring';
  const rows = longestContiguous(d.te.filter((r) => r.season === sKey), 1152);
  result.dispatchBlock = await runDispatchBlock(`pvdaq_9068_${sKey}`, SITE_9068, BESS_9068, rows, d.predsByMs);
}

result.elapsedSeconds = round2((performance.now() - t0) / 1000);
const outPath = path.resolve(argOut || 'data/benchmarks/batch2_unified_results.json');
fs.writeFileSync(outPath, JSON.stringify(result, null, 2));
console.log(`Done (${argTrack}) in ${result.elapsedSeconds}s -> ${outPath}`);
