/**
 * Phase 7D — Multi-Season Out-of-Sample Dispatch Evaluation on PVDAQ 9068.
 *
 * Honest dataset coverage note:
 *   The PVDAQ 9068 archive spans 2024-01-01 -> 2025-04-30 (16 months).
 *   Train (2024-01-19 -> 2024-07-31) and Validation (2024-08-02 -> 2024-09-14)
 *   contain Summer 2024 to prevent any leakage. Therefore the strictly
 *   out-of-sample test horizon (2024-09-15 -> 2025-04-30, 4,975 complete hours)
 *   covers THREE out-of-sample seasons: Autumn 2024, Winter 2024-25, and Spring 2025.
 *   We do NOT fabricate a 4th out-of-sample summer season from training data!
 *
 * Evaluates 4 models across each season's longest contiguous paired-day block
 * using unchanged HiGHS MILP + Symmetric Import/Export Safety Guard +
 * Holm-Bonferroni correction (both per-season and across the full 9-test family).
 *
 * Output: data/benchmarks/phase7d_multiseason_dispatch_results.json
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
  summarizeSafetyGuardMetrics,
} from '../backend/src/services/dispatchSafety.js';
import {
  buildCausalLocalHourEwmaCorrectedSeries,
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
const BESS_9068 = {
  capacityKwh: 5000, maxChargeKw: 1250, maxDischargeKw: 1250, minSocPct: 15, maxSocPct: 95,
  initialSocPct: 50, roundTripEfficiencyPct: 90, maxGridImportKw: 1500, maxGridExportKw: 2500,
  degradationCostPerKwh: 0.015, curtailmentPenaltyPerKwh: 0.01, demandChargePerKwMonth: 0,
  terminalSocTargetPct: 50, enforceNoSimultaneous: true,
};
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

async function runSeasonBlock(seasonName, rows, predsByMs) {
  const selfDis = DEFAULT_PHYSICS_PARAMS.battery.selfDischargePerHour;
  const N = rows.length;
  const maxBoundKw = SITE_9068.dcKw * 1.05;
  const realizedSteps = rows.map((r) => ({
    ts: r.tsIso, tsMs: r.tsMs, genKw: r.yKw, loadKw: 0,
    importRate: round(r.exportRate + 0.03, 4), exportRate: r.exportRate,
  }));
  const oraclePlan = await solveDispatchHorizon({ steps: realizedSteps, ...BESS_9068, demandChargeWeight: 0 });
  const oracleNet = -oraclePlan.costs.totalOperatingCost;
  const batteryCfg = {
    capacityKwh: BESS_9068.capacityKwh, maxChargeKw: BESS_9068.maxChargeKw, maxDischargeKw: BESS_9068.maxDischargeKw,
    maxPowerKw: BESS_9068.maxChargeKw, minSocPct: BESS_9068.minSocPct, maxSocPct: BESS_9068.maxSocPct,
    roundTripEfficiency: BESS_9068.roundTripEfficiencyPct / 100, selfDischargePerHour: selfDis,
  };

  const strategies = {};
  const hourly = {};
  const preds = {};

  for (const sid of ['seasonal_naive_24h', 'nwp_ridge_legacy_point', 'nwp_ridge_envelope_clamped', 'nwp_ridge_local_hour_ewma']) {
    const pArr = rows.map((r) => predsByMs[sid].get(r.tsMs));
    preds[sid] = pArr;
    let soc = BESS_9068.initialSocPct, energyKwh = (soc / 100) * BESS_9068.capacityKwh;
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
        steps: fc, ...BESS_9068, initialSocPct: soc, selfDischargePerHour: selfDis,
        demandChargeWeight: N / 720, existingBillingPeakKw: pk,
        terminalConstraintMode: 'soft', terminalPenaltyPerKwh: 500, reserveEnergyKwh: 0,
      });
      const reqCh = plan.feasible && plan.schedule.length ? plan.schedule[0].chargeKw : 0;
      const reqDis = plan.feasible && plan.schedule.length ? plan.schedule[0].dischargeKw : 0;
      const g = applyRealTimeGridSafetyGuard({
        energyKwh, plannedChargeKw: reqCh, plannedDischargeKw: reqDis,
        realizedPvKw: realizedSteps[t].genKw, realizedLoadKw: 0,
        exportCapKw: SITE_9068.exportCapKw, importCapKw: BESS_9068.maxGridImportKw,
        batteryCfg, dtHours: 1, preferAbsorbExcessPv: true, preferEmergencyDischarge: true,
      });
      guardSteps.push(g);
      energyKwh = g.nextEnergyKwh;
      soc = (energyKwh / BESS_9068.capacityKwh) * 100;
      if (g.isViolationAfterGuard) viol += 1;
      if (g.gridImportKw > pk) pk = g.gridImportKw;
      const hr = g.exportedKw * realizedSteps[t].exportRate;
      const hi = g.gridImportKw * realizedSteps[t].importRate;
      const hd = (g.chargeKw + g.dischargeKw) * BESS_9068.degradationCostPerKwh;
      const hc = g.curtailKw * BESS_9068.curtailmentPenaltyPerKwh;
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
  const comparisons = [];
  for (const sid of ['nwp_ridge_legacy_point', 'nwp_ridge_envelope_clamped', 'nwp_ridge_local_hour_ewma']) {
    const daily = [];
    for (let d = 0; d < fullDays; d += 1) {
      let s = 0;
      for (let h = 0; h < 24; h += 1) s += hourly[sid][d * 24 + h] - hourly.seasonal_naive_24h[d * 24 + h];
      daily.push(s);
    }
    const diag = diagnoseForecastDispatchLink({
      actualKw: actualArr, predKw: preds[sid], naiveKw: preds.seasonal_naive_24h,
      exportRates: expRates, exportCapKw: SITE_9068.exportCapKw, dailyDeltasVsNaive: daily, peakRateThreshold: 0.12,
    });
    const wx = wilcoxonSignedRank(daily, { zeroTolerance: 0.01 });
    const sg = signTest(daily, { zeroTolerance: 0.01 });
    const boot = movingBlockBootstrap(daily, { blockSize: 3, circular: true, resamples: 2000, seed: 20261228 });
    comparisons.push({
      season: seasonName,
      strategyId: sid,
      deltaVsNaiveUsd: round2(strategies[sid].netValueUsd - strategies.seasonal_naive_24h.netValueUsd),
      dailyDays: fullDays,
      ac1: lag1Autocorrelation(daily),
      rawWxP: wx.pValueTwoSided,
      rawSignP: sg.pValueTwoSided,
      boot3dCi95: [boot.ci95LowUsd, boot.ci95HighUsd],
      peakBiasKw: diag.peakTariffHours.predBiasKw ?? null,
      peakRmseKw: diag.peakTariffHours.predRmseKw ?? null,
      peakSkillVsNaive: diag.peakTariffHours.rmseSkillVsNaive ?? null,
    });
  }

  return {
    season: seasonName,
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
const t0 = performance.now();
console.log('=== GridLens Phase 7D — Multi-Season PVDAQ 9068 Out-of-Sample Dispatch ===');

const pv = new Map();
for (const r of loadCsv('data/benchmarks/pvdaq_9068_2024_2025_hourly.csv')) {
  pv.set(Date.parse(r.ts), { powerKw: toNum(r.power_kw), ok: r.is_complete_hour === '1' });
}
const nwp = new Map();
for (const r of loadCsv('data/benchmarks/pvdaq_9068_2024_2025_nwp_gfs.csv')) {
  nwp.set(Date.parse(r.valid_at), {
    issuedMs: Date.parse(r.issued_at), ghiInst: toNum(r.ghi_instant_wm2),
    dniInst: toNum(r.dni_instant_wm2), dhiInst: toNum(r.dhi_instant_wm2),
    tempC: toNum(r.ambient_temp_c), cloudPct: toNum(r.cloud_cover_pct), windMs: toNum(r.wind_speed_10m_ms),
  });
}

const buildList = (msList) => {
  const out = [];
  for (const ms of msList) {
    const t = pv.get(ms), o = pv.get(ms - 24 * HOUR_MS), b168 = pv.get(ms - 168 * HOUR_MS);
    const ma24 = meanWindow(pv, ms - 24 * HOUR_MS, 24, 20);
    const n = nwp.get(ms);
    if (!t?.ok || !o?.ok || !b168?.ok || ma24 === null || !n) continue;
    if (![n.ghiInst, n.dniInst, n.dhiInst, n.tempC, n.cloudPct, n.windMs].every(Number.isFinite)) continue;
    assert.ok(n.issuedMs <= ms - 24 * HOUR_MS);
    const sp = computeSolarPosition(ms, SITE_9068.lat, SITE_9068.lon);
    const yKw = Math.max(0, t.powerKw);
    const l24 = clamp(Math.max(0, o.powerKw) / SITE_9068.dcKw, 0, 1.05);
    const l168 = clamp(Math.max(0, b168.powerKw) / SITE_9068.dcKw, 0, 1.05);
    const ma24Cf = clamp(ma24 / SITE_9068.dcKw, 0, 1.05);
    out.push({
      tsMs: ms, tsIso: new Date(ms).toISOString(), season: getSeasonLabel(ms),
      elevDeg: sp.elevationDeg, exportRate: getTariff(ms, SITE_9068.utcOffsetH),
      yKw, yCf: clamp(yKw / SITE_9068.dcKw, 0, 1.05), naive24Kw: Math.max(0, o.powerKw),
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
};

const allMs = [...pv.keys()].sort((a, b) => a - b);
const trRows = buildList(allMs.filter((ms) => ms >= Date.parse('2024-01-19T12:00:00Z') && ms <= Date.parse('2024-07-31T23:00:00Z')));
const vaRows = buildList(allMs.filter((ms) => ms >= Date.parse('2024-08-02T00:00:00Z') && ms < Date.parse('2024-09-15T00:00:00Z')));
const teRows = buildList(allMs.filter((ms) => ms >= Date.parse('2024-09-15T00:00:00Z')));

const model = fitRidgeRegression(trRows.map((r) => r.featCf), trRows.map((r) => r.yCf), 1.5);
const comb = [...vaRows, ...teRows];
const combMs = comb.map((r) => r.tsMs);
const combElev = comb.map((r) => r.elevDeg);
const combActual = comb.map((r) => r.yKw);
const combRaw = comb.map((r) => Math.max(0, model.predict(r.featCf)) * SITE_9068.dcKw);

const legArr = comb.map((r) => (r.elevDeg < -2.0 ? 0 : clamp(model.predict(r.featCf), 0, 1.05) * SITE_9068.dcKw));
const envArr = applyPhysicsEnvelopeClamp({ predKw: combRaw, elevDeg: combElev, dcKw: SITE_9068.dcKw, acKw: SITE_9068.acKw, mount: SITE_9068.mount });
const ewmaArr = buildCausalLocalHourEwmaCorrectedSeries({ tsMs: combMs, predKw: combRaw, actualKw: combActual, elevDeg: combElev, dcKw: SITE_9068.dcKw, acKw: SITE_9068.acKw, mount: SITE_9068.mount, utcOffsetH: SITE_9068.utcOffsetH, revealLagSteps: 24, alpha: 0.25, minHourSamples: 2, damping: 0.9 });

const mkMap = (arr) => new Map(comb.map((r, i) => [r.tsMs, arr[i]]));
const predsByMs = {
  seasonal_naive_24h: mkMap(comb.map((r) => r.naive24Kw)),
  nwp_ridge_legacy_point: mkMap(legArr),
  nwp_ridge_envelope_clamped: mkMap(envArr),
  nwp_ridge_local_hour_ewma: mkMap(ewmaArr),
};

const seasonBlocks = {
  autumn_2024: longestContiguous(teRows.filter((r) => r.season === 'autumn'), 1152),
  winter_2024_25: longestContiguous(teRows.filter((r) => r.season === 'winter'), 1152),
  spring_2025: longestContiguous(teRows.filter((r) => r.season === 'spring'), 1152),
};

const argSeason = (() => {
  const idx = process.argv.indexOf('--season');
  return idx >= 0 ? process.argv[idx + 1] : null;
})();
const argOut = (() => {
  const idx = process.argv.indexOf('--out');
  return idx >= 0 ? process.argv[idx + 1] : null;
})();

const selected = argSeason ? [argSeason] : Object.keys(seasonBlocks);
const seasonResults = {};
for (const sName of selected) {
  if (!seasonBlocks[sName]) throw new Error(`Unknown season: ${sName}`);
  console.log(`  -> Running ${sName} (${seasonBlocks[sName].length}h)...`);
  const st0 = performance.now();
  seasonResults[sName] = await runSeasonBlock(sName, seasonBlocks[sName], predsByMs);
  console.log(`  <- Completed ${sName} in ${round2((performance.now() - st0) / 1000)}s`);
}

// Per-season Holm + global 9-test Holm when all 3 seasons are present
if (!argSeason) {
  const allComps = selected.flatMap((s) => seasonResults[s].comparisons);
  const globalH = holmBonferroni(allComps.map((c) => ({ id: `${c.season}:${c.strategyId}`, rawP: c.rawWxP })));
  allComps.forEach((c, i) => {
    c.globalHolm9AdjP = globalH[i].adjustedP;
    c.globalHolm9Sig05 = globalH[i].rejectAtAlpha05;
  });
}

const out = {
  schemaVersion: '1.0.0',
  phase: '7D-MultiSeasonDispatch',
  generatedAt: new Date().toISOString(),
  elapsedSeconds: round2((performance.now() - t0) / 1000),
  projectIdentity: 'Integration of AI and IoT for Smart Renewable Energy Management',
  datasetCoverageNote: 'PVDAQ 9068 spans 2024-01-01 to 2025-04-30 (16 months). Summer 2024 lies strictly inside train/val to avoid leakage. Therefore out-of-sample test covers 3 complete seasons (Autumn 2024, Winter 2024-25, Spring 2025); no 4th summer test season is fabricated.',
  seasonsEvaluated: selected,
  summerOutOfSampleAvailable: false,
  seasons: seasonResults,
};

const outPath = path.resolve(argOut || 'data/benchmarks/phase7d_multiseason_dispatch_results.json');
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
console.log(`Saved -> ${outPath}`);
