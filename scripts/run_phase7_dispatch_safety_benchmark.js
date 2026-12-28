/**
 * Phase 7 (Stage 2H) — Closed-Loop Dispatch Safety & Dusk-Calibrated Solar Forecast
 * Real-World Multi-Site Benchmark Validation.
 *
 * Uses the exact same chronological splits, batteries, tariffs, HiGHS MILP solver,
 * deadband ($0.01/day), and Holm-Bonferroni statistics as Phase 6D Stage 2F across:
 *   1. pvdaq_2107_ref_1mwh  (CA fixed 25° S, 893 kW DC, 1 MWh / 250 kW / 500 kW exp)
 *   2. pvdaq_2107_bess_2mwh (CA fixed 25° S, 893 kW DC, 2 MWh / 500 kW / 500 kW exp)
 *   3. pvdaq_9068_ref_5mwh  (CO 1-axis tracker, 4.74 MW DC, 5 MWh / 1.25 MW / 2.5 MW exp, Winter)
 *
 * Preserves ALL Phase 5–6D Stage 2F artifacts byte-for-byte.
 * Outputs: data/benchmarks/phase7_dispatch_safety_results.json
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clamp, DEFAULT_PHYSICS_PARAMS, round, stepBatteryState } from '../backend/src/services/physics.js';
import { fitRidgeRegression } from '../backend/src/services/forecasting.js';
import { computeSolarPosition } from '../backend/src/services/solarPhysics.js';
import { diagnoseForecastDispatchLink } from '../backend/src/services/dispatchReliability.js';
import {
  applyPhysicsEnvelopeClamp,
  applyRealTimeGridSafetyGuard,
  buildCausalElevationBiasCorrectedSeries,
  summarizeSafetyGuardMetrics,
} from '../backend/src/services/dispatchSafety.js';
import { solveDispatchHorizon } from '../backend/src/services/lpOptimizer.js';
import {
  holmBonferroni,
  lag1Autocorrelation,
  movingBlockBootstrap,
  signTest,
  wilcoxonSignedRank,
} from './lib/stage2c_r1_stats_lib.js';

const HOUR_MS = 3_600_000;
const SITE_2107 = { id: 'pvdaq_2107', lat: 38.996306, lon: -122.134111, dcKw: 893.0, acKw: 704.8, exportCapKw: 500, utcOffsetH: -7, mount: 'fixed_25S' };
const SITE_9068 = { id: 'pvdaq_9068', lat: 40.3864, lon: -104.5512, dcKw: 4738.0, acKw: 3820.0, exportCapKw: 2500, utcOffsetH: -7, mount: 'single_axis_tracker' };

const round2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);

function loadCsv(p) {
  const lines = fs.readFileSync(path.resolve(p), 'utf8').trim().split(/\r?\n/);
  const hdr = lines[0].split(',');
  return lines.slice(1).map((line) => {
    const vals = line.split(',');
    const o = {};
    hdr.forEach((h, i) => { o[h] = vals[i] ?? ''; });
    return o;
  });
}

function toNum(v) {
  if (v === '' || v === null || v === undefined) return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function calFeat(tsMs) {
  const d = new Date(tsMs);
  const hr = d.getUTCHours() + d.getUTCMinutes() / 60;
  const doy = Math.floor((tsMs - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86_400_000) + 1;
  return [Math.sin(2 * Math.PI * hr / 24), Math.cos(2 * Math.PI * hr / 24), Math.sin(2 * Math.PI * doy / 365.25), Math.cos(2 * Math.PI * doy / 365.25)];
}

function meanWindow(map, endMs, hours = 24, minValid = 20) {
  let s = 0, c = 0;
  for (let k = 0; k < hours; k += 1) {
    const r = map.get(endMs - k * HOUR_MS);
    if (r?.isComplete && Number.isFinite(r.powerKw)) { s += Math.max(0, r.powerKw); c += 1; }
  }
  return c >= minValid ? s / c : null;
}

function getCaTariff(tsIso, utcOffsetH = -7) {
  const lh = (new Date(tsIso).getUTCHours() + utcOffsetH + 24) % 24;
  return lh >= 16 && lh < 21 ? 0.18 : lh >= 21 ? 0.08 : 0.04;
}

function loadSite2107() {
  const pv = new Map();
  for (const r of loadCsv('data/benchmarks/pvdaq_2107_2024_hourly.csv')) {
    const ms = Date.parse(r.ts);
    pv.set(ms, { ts: r.ts, ms, powerKw: toNum(r.power_kw), isComplete: r.is_complete_hour === '1' });
  }
  const nwp = new Map();
  for (const r of loadCsv('data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv')) {
    if (r.model !== 'gfs_seamless') continue;
    nwp.set(Date.parse(r.valid_at), {
      issuedMs: Date.parse(r.issued_at), ghiInst: toNum(r.ghi_instant_wm2),
      tempC: toNum(r.ambient_temp_c), cloudPct: toNum(r.cloud_cover_pct), windMs: toNum(r.wind_speed_10m_ms),
    });
  }
  for (const r of loadCsv('data/benchmarks/pvdaq_2107_2024_nwp_phase6d_instant.csv')) {
    if (r.model !== 'gfs_seamless') continue;
    const cur = nwp.get(Date.parse(r.valid_at));
    if (cur) { cur.dniInst = toNum(r.dni_instant_wm2); cur.dhiInst = toNum(r.dhi_instant_wm2); }
  }
  return { pv, nwp };
}

function loadSite9068() {
  const pv = new Map();
  for (const r of loadCsv('data/benchmarks/pvdaq_9068_2024_2025_hourly.csv')) {
    const ms = Date.parse(r.ts);
    pv.set(ms, { ts: r.ts, ms, powerKw: toNum(r.power_kw), isComplete: r.is_complete_hour === '1' });
  }
  const nwp = new Map();
  for (const r of loadCsv('data/benchmarks/pvdaq_9068_2024_2025_nwp_gfs.csv')) {
    nwp.set(Date.parse(r.valid_at), {
      issuedMs: Date.parse(r.issued_at), ghiInst: toNum(r.ghi_instant_wm2),
      dniInst: toNum(r.dni_instant_wm2), dhiInst: toNum(r.dhi_instant_wm2),
      tempC: toNum(r.ambient_temp_c), cloudPct: toNum(r.cloud_cover_pct), windMs: toNum(r.wind_speed_10m_ms),
    });
  }
  return { pv, nwp };
}

function buildCfRow(site, pvMap, nwpMap, tsMs) {
  const t = pvMap.get(tsMs);
  const o = pvMap.get(tsMs - 24 * HOUR_MS);
  const b168 = pvMap.get(tsMs - 168 * HOUR_MS);
  const ma24 = meanWindow(pvMap, tsMs - 24 * HOUR_MS, 24, 20);
  const n = nwpMap.get(tsMs);
  if (!t?.isComplete || !o?.isComplete || !b168?.isComplete || ma24 === null || !n) return null;
  if (!Number.isFinite(n.ghiInst) || !Number.isFinite(n.dniInst) || !Number.isFinite(n.dhiInst) || !Number.isFinite(n.tempC) || !Number.isFinite(n.cloudPct) || !Number.isFinite(n.windMs)) return null;
  assert.ok(n.issuedMs <= tsMs - 24 * HOUR_MS);
  const sp = computeSolarPosition(tsMs, site.lat, site.lon);
  const yKw = Math.max(0, t.powerKw);
  const yCf = clamp(yKw / site.dcKw, 0, 1.05);
  const lag24Cf = clamp(Math.max(0, o.powerKw) / site.dcKw, 0, 1.05);
  const lag168Cf = clamp(Math.max(0, b168.powerKw) / site.dcKw, 0, 1.05);
  const ma24Cf = clamp(ma24 / site.dcKw, 0, 1.05);
  return {
    tsMs, tsIso: new Date(tsMs).toISOString(),
    elevDeg: sp.elevationDeg,
    yKw, yCf, naive24Kw: Math.max(0, o.powerKw),
    exportRate: getCaTariff(new Date(tsMs).toISOString(), site.utcOffsetH),
    featCf: [
      n.ghiInst / 1000, n.dniInst / 1000, n.dhiInst / 1000,
      n.tempC / 40, n.cloudPct / 100, n.windMs / 10,
      (n.ghiInst / 1000) * (n.tempC / 40),
      Math.max(0, Math.sin(sp.elevationDeg * Math.PI / 180)),
      lag24Cf, lag168Cf, ma24Cf, ...calFeat(tsMs),
    ],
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

const clampLegacy = (raw, elevDeg, ceilKw) => (elevDeg < -2.0 ? 0 : clamp(raw, 0, ceilKw));

async function runScenario({ name, site, trCf, vaCf, teRows, bess }) {
  const model = fitRidgeRegression(trCf.map((r) => r.featCf), trCf.map((r) => r.yCf), 1.5);
  const maxBoundKw = site.dcKw * 1.05;

  // Build validation+test timeline so causal elevation-bin bias correction warms up strictly on past rows
  const combined = [...vaCf, ...teRows];
  const teStartIdx = vaCf.length;
  const combRawPredKw = combined.map((r) => Math.max(0, model.predict(r.featCf)) * site.dcKw);
  const combLegacyPredKw = combined.map((r) => clampLegacy(model.predict(r.featCf), r.elevDeg, 1.05) * site.dcKw);
  const combActualKw = combined.map((r) => r.yKw);
  const combElev = combined.map((r) => r.elevDeg);

  const combEnvelopeKw = applyPhysicsEnvelopeClamp({
    predKw: combRawPredKw,
    elevDeg: combElev,
    dcKw: site.dcKw,
    acKw: site.acKw,
    mount: site.mount,
  });

  const combElevBiasKw = buildCausalElevationBiasCorrectedSeries({
    predKw: combRawPredKw,
    actualKw: combActualKw, // STRICTLY j <= t - 24
    elevDeg: combElev,
    dcKw: site.dcKw,
    acKw: site.acKw,
    mount: site.mount,
    revealLagSteps: 24,
    windowHours: 336,
    minBinSamples: 12,
    damping: 0.85,
  });

  const strategiesPreds = {
    seasonal_naive_24h: teRows.map((r) => r.naive24Kw),
    nwp_ridge_legacy_point: combLegacyPredKw.slice(teStartIdx),
    nwp_ridge_envelope_clamped: combEnvelopeKw.slice(teStartIdx),
    nwp_ridge_elev_bias_corrected: combElevBiasKw.slice(teStartIdx),
  };

  const realizedSteps = teRows.map((r) => ({
    ts: r.tsIso, tsMs: r.tsMs, genKw: r.yKw, loadKw: 0,
    importRate: round(r.exportRate + 0.03, 4), exportRate: r.exportRate,
  }));

  const selfDis = DEFAULT_PHYSICS_PARAMS.battery.selfDischargePerHour;
  const oneWayEff = Math.sqrt(bess.roundTripEfficiencyPct / 100);
  const N = realizedSteps.length;
  const oraclePlan = await solveDispatchHorizon({ steps: realizedSteps, ...bess, demandChargeWeight: 0 });
  const oracleNet = -oraclePlan.costs.totalOperatingCost;

  const batteryCfg = {
    capacityKwh: bess.capacityKwh,
    maxChargeKw: bess.maxChargeKw,
    maxDischargeKw: bess.maxDischargeKw,
    maxPowerKw: bess.maxChargeKw,
    minSocPct: bess.minSocPct,
    maxSocPct: bess.maxSocPct,
    roundTripEfficiency: bess.roundTripEfficiencyPct / 100,
    selfDischargePerHour: selfDis,
  };

  const results = {};
  const hourlyByMode = { unguarded: {}, guarded: {} };

  for (const mode of ['unguarded', 'guarded']) {
    results[mode] = {};
    for (const [sid, predArr] of Object.entries(strategiesPreds)) {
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

        let exp = 0, imp = 0, curt = 0, throughput = 0;
        if (mode === 'unguarded') {
          const act = stepBatteryState({
            socPct: soc, energyCapacityKwh: bess.capacityKwh, ratedPowerKw: bess.maxChargeKw,
            requestedNetKw: clamp(reqCh - reqDis, -bess.maxDischargeKw, bess.maxChargeKw),
            dtHours: 1, minSocPct: bess.minSocPct, maxSocPct: bess.maxSocPct,
            chargeEfficiency: oneWayEff, dischargeEfficiency: oneWayEff, selfDischargePerHour: selfDis,
          });
          soc = act.nextSocPct;
          energyKwh = (soc / 100) * bess.capacityKwh;
          const net = -realizedSteps[t].genKw + act.actualPowerKw;
          imp = Math.max(0, net);
          const sur = Math.max(0, -net);
          exp = Math.min(sur, site.exportCapKw);
          curt = Math.max(0, sur - exp);
          throughput = act.energyThroughputKwh;
          if (realizedSteps[t].genKw - act.actualPowerKw > site.exportCapKw + 1e-3 && act.actualPowerKw < -1e-3) {
            // Check true battery-discharge export overrun
          }
          // Match exact Stage 2F violation definition (imp > maxGridImportKw or realized discharge+pv > cap)
          if (sur > site.exportCapKw + 1e-3 || imp > bess.maxGridImportKw + 1e-3) viol += 1;
        } else {
          const g = applyRealTimeGridSafetyGuard({
            energyKwh,
            plannedChargeKw: reqCh,
            plannedDischargeKw: reqDis,
            realizedPvKw: realizedSteps[t].genKw,
            realizedLoadKw: 0,
            exportCapKw: site.exportCapKw,
            importCapKw: bess.maxGridImportKw,
            batteryCfg,
            dtHours: 1,
            preferAbsorbExcessPv: true,
            preferEmergencyDischarge: true,
          });
          guardSteps.push(g);
          energyKwh = g.nextEnergyKwh;
          soc = (energyKwh / bess.capacityKwh) * 100;
          exp = g.exportedKw;
          imp = g.gridImportKw;
          curt = g.curtailKw;
          throughput = g.chargeKw + g.dischargeKw;
          if (g.isViolationAfterGuard || exp > site.exportCapKw + 1e-3 || imp > bess.maxGridImportKw + 1e-3) viol += 1;
        }

        if (imp > pk) pk = imp;
        const hr = exp * realizedSteps[t].exportRate;
        const hi = imp * realizedSteps[t].importRate;
        const hd = throughput * bess.degradationCostPerKwh;
        const hc = curt * bess.curtailmentPenaltyPerKwh;
        rev += hr; impC += hi; degC += hd; curtC += hc; totCurt += curt;
        hNet[t] = hr - hi - hd - hc;
      }

      hourlyByMode[mode][sid] = hNet;
      const netVal = rev - impC - degC - curtC;
      results[mode][sid] = {
        netValueUsd: round2(netVal),
        regretVsOracleUsd: round2(oracleNet - netVal),
        curtailmentKwh: round2(totCurt),
        endSocPct: round2(soc),
        violations: viol,
        ...(mode === 'guarded' ? { safetyGuard: summarizeSafetyGuardMetrics(guardSteps) } : {}),
      };
    }
  }

  // Paired Holm-Bonferroni stats & peak-hour error diagnostics (on guarded mode)
  const fullDays = Math.floor(N / 24);
  const actualArr = realizedSteps.map((s) => s.genKw);
  const expRates = realizedSteps.map((s) => s.exportRate);
  const statsRaw = [];
  const diagnostics = {};

  for (const sid of Object.keys(strategiesPreds)) {
    if (sid === 'seasonal_naive_24h') continue;
    const daily = [];
    for (let d = 0; d < fullDays; d += 1) {
      let s = 0;
      for (let h = 0; h < 24; h += 1) s += hourlyByMode.guarded[sid][d * 24 + h] - hourlyByMode.guarded.seasonal_naive_24h[d * 24 + h];
      daily.push(s);
    }
    diagnostics[sid] = diagnoseForecastDispatchLink({
      actualKw: actualArr,
      predKw: strategiesPreds[sid],
      naiveKw: strategiesPreds.seasonal_naive_24h,
      exportRates: expRates,
      exportCapKw: site.exportCapKw,
      dailyDeltasVsNaive: daily,
      peakRateThreshold: 0.12,
    });
    const wx = wilcoxonSignedRank(daily, { zeroTolerance: 0.01 });
    const sg = signTest(daily, { zeroTolerance: 0.01 });
    const boot = movingBlockBootstrap(daily, { blockSize: 3, circular: true, resamples: 2000, seed: 20261228 });
    statsRaw.push({ sid, deltaVsNaiveUsd: round2(results.guarded[sid].netValueUsd - results.guarded.seasonal_naive_24h.netValueUsd), ac1: lag1Autocorrelation(daily), wx, sg, boot });
  }

  const wxH = holmBonferroni(statsRaw.map((x) => ({ id: x.sid, rawP: x.wx.pValueTwoSided })));
  const stats = Object.fromEntries(statsRaw.map((x, i) => [x.sid, {
    deltaVsNaiveUsd: x.deltaVsNaiveUsd,
    ac1: x.ac1,
    wxP: x.wx.pValueTwoSided,
    wxHolmAdjP: wxH[i].adjustedP,
    wxRejectHolm05: wxH[i].rejectAtAlpha05,
    boot3dCi95: [x.boot.ci95LowUsd, x.boot.ci95HighUsd],
  }]));

  return {
    name,
    siteId: site.id,
    fromUtc: realizedSteps[0].ts,
    toUtc: realizedSteps[N - 1].ts,
    hours: N,
    oracleNetValueUsd: round2(oracleNet),
    unguarded: results.unguarded,
    guarded: results.guarded,
    statsGuardedVsNaive: stats,
    diagnosticsVsNaive: diagnostics,
  };
}

// =========================================================================
// MAIN
// =========================================================================
const t0 = performance.now();
console.log('=== GridLens Phase 7 (Stage 2H) — Dispatch Safety & Dusk Calibration Benchmark ===');
const s2107 = loadSite2107();
const s9068 = loadSite9068();

const pre2107 = [...s2107.pv.keys()].filter((ms) => ms >= Date.parse('2024-03-07T00:00:00Z') && ms < Date.parse('2024-09-15T05:00:00Z')).sort((a, b) => a - b);
const trCut2107 = pre2107[Math.floor(pre2107.length * 0.75)];
const tr2107Cf = pre2107.filter((ms) => ms <= trCut2107).map((ms) => buildCfRow(SITE_2107, s2107.pv, s2107.nwp, ms)).filter(Boolean);
const va2107Cf = pre2107.filter((ms) => ms > trCut2107 + 24 * HOUR_MS).map((ms) => buildCfRow(SITE_2107, s2107.pv, s2107.nwp, ms)).filter(Boolean);
const te2107Ms = [];
for (let ms = Date.parse('2024-09-15T05:00:00Z'); ms <= Date.parse('2024-11-02T06:00:00Z'); ms += HOUR_MS) te2107Ms.push(ms);
const te2107Disp = contiguousSlice(te2107Ms.map((ms) => buildCfRow(SITE_2107, s2107.pv, s2107.nwp, ms)).filter(Boolean), 1152);

const all9068 = [...s9068.pv.keys()].sort((a, b) => a - b);
const tr9068Cf = all9068.filter((ms) => ms >= Date.parse('2024-01-19T12:00:00Z') && ms <= Date.parse('2024-07-31T23:00:00Z')).map((ms) => buildCfRow(SITE_9068, s9068.pv, s9068.nwp, ms)).filter(Boolean);
const va9068Cf = all9068.filter((ms) => ms >= Date.parse('2024-08-02T00:00:00Z') && ms < Date.parse('2024-09-15T00:00:00Z')).map((ms) => buildCfRow(SITE_9068, s9068.pv, s9068.nwp, ms)).filter(Boolean);
const te9068Disp = contiguousSlice(all9068.filter((ms) => ms >= Date.parse('2024-09-15T00:00:00Z')).map((ms) => buildCfRow(SITE_9068, s9068.pv, s9068.nwp, ms)).filter(Boolean), 1152);

const bess2107Ref = { capacityKwh: 1000, maxChargeKw: 250, maxDischargeKw: 250, minSocPct: 15, maxSocPct: 95, initialSocPct: 50, roundTripEfficiencyPct: 90, maxGridImportKw: 300, maxGridExportKw: 500, degradationCostPerKwh: 0.015, curtailmentPenaltyPerKwh: 0.01, demandChargePerKwMonth: 0, terminalSocTargetPct: 50, enforceNoSimultaneous: true };
const bess2107Big = { ...bess2107Ref, capacityKwh: 2000, maxChargeKw: 500, maxDischargeKw: 500 };
const bess9068Ref = { capacityKwh: 5000, maxChargeKw: 1250, maxDischargeKw: 1250, minSocPct: 15, maxSocPct: 95, initialSocPct: 50, roundTripEfficiencyPct: 90, maxGridImportKw: 1500, maxGridExportKw: 2500, degradationCostPerKwh: 0.015, curtailmentPenaltyPerKwh: 0.01, demandChargePerKwMonth: 0, terminalSocTargetPct: 50, enforceNoSimultaneous: true };

const argScenario = (() => {
  const idx = process.argv.indexOf('--scenario');
  return idx >= 0 ? process.argv[idx + 1] : null;
})();
const argOut = (() => {
  const idx = process.argv.indexOf('--out');
  return idx >= 0 ? process.argv[idx + 1] : null;
})();

const scenarioDefs = {
  pvdaq_2107_ref_1mwh: () => runScenario({ name: 'pvdaq_2107_ref_1mwh', site: SITE_2107, trCf: tr2107Cf, vaCf: va2107Cf, teRows: te2107Disp, bess: bess2107Ref }),
  pvdaq_2107_bess_2mwh: () => runScenario({ name: 'pvdaq_2107_bess_2mwh', site: SITE_2107, trCf: tr2107Cf, vaCf: va2107Cf, teRows: te2107Disp, bess: bess2107Big }),
  pvdaq_9068_ref_5mwh: () => runScenario({ name: 'pvdaq_9068_ref_5mwh', site: SITE_9068, trCf: tr9068Cf, vaCf: va9068Cf, teRows: te9068Disp, bess: bess9068Ref }),
};

const selectedNames = argScenario ? [argScenario] : Object.keys(scenarioDefs);
const scenariosOut = {};
for (const sName of selectedNames) {
  if (!scenarioDefs[sName]) throw new Error(`Unknown scenario: ${sName}`);
  const st0 = performance.now();
  console.log(`  -> Running scenario ${sName}...`);
  scenariosOut[sName] = await scenarioDefs[sName]();
  console.log(`  <- Completed ${sName} in ${round2((performance.now() - st0) / 1000)}s`);
}

const out = {
  schemaVersion: '1.1.0',
  phase: '7B-SymmetricGuard',
  generatedAt: new Date().toISOString(),
  projectIdentity: 'Integration of AI and IoT for Smart Renewable Energy Management',
  scenarios: scenariosOut,
};
out.elapsedSeconds = round2((performance.now() - t0) / 1000);

const outPath = path.resolve(argOut || 'data/benchmarks/phase7b_symmetric_safety_results.json');
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));

console.log(`\nDone in ${out.elapsedSeconds}s -> ${outPath}`);
for (const [k, sc] of Object.entries(out.scenarios)) {
  console.log(`\n[${k}] (${sc.hours}h, oracle=$${sc.oracleNetValueUsd})`);
  for (const sid of Object.keys(sc.guarded)) {
    const ug = sc.unguarded[sid];
    const gd = sc.guarded[sid];
    const st = sc.statsGuardedVsNaive[sid];
    const pk = sc.diagnosticsVsNaive[sid]?.peakTariffHours;
    const pkStr = pk ? `pkBias=${pk.predBiasKw}kW pkSkill=${pk.rmseSkillVsNaive}` : 'REF';
    const stStr = st ? `dN=$${st.deltaVsNaiveUsd} adjP=${st.wxHolmAdjP}` : 'REF';
    console.log(`  ${sid.padEnd(32)}: unguarded(net=$${ug.netValueUsd}, viol=${ug.violations}) | guarded(net=$${gd.netValueUsd}, viol=${gd.violations}, clip=${gd.safetyGuard.clippedDischargeKwh}kWh, abs=${gd.safetyGuard.absorbedExcessKwh}kWh, curt=${gd.safetyGuard.curtailedKwh}kWh) | ${stStr} | ${pkStr}`);
  }
}
