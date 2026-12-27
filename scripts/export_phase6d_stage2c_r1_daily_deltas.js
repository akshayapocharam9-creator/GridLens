/**
 * Deterministic Export-Only Replay for Phase 6D Stage 2C-r1 Daily Paired Deltas.
 *
 * Preserves `lpOptimizer.js`, `solarPhysics.js`, `forecasting.js`, `run_phase6d_stage2c_robustness.js`,
 * and `data/benchmarks/phase6d_stage2c_robustness_results.json` BYTE-FOR-BYTE.
 *
 * Replays the exact `runRollingHorizonDispatch` loop using `solveDispatchHorizon` +
 * `stepBatteryState` directly so BOTH unrounded hourly/daily net values (before `round(x, 2)`)
 * AND rounded timeline-derived hourly/daily net values are captured verbatim.
 *
 * Verifies exact parity (`|diff| <= $0.01`) against every original aggregate total in
 * `data/benchmarks/phase6d_stage2c_robustness_results.json`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { clamp, DEFAULT_PHYSICS_PARAMS, round, stepBatteryState } from '../backend/src/services/physics.js';
import { fitRidgeRegression } from '../backend/src/services/forecasting.js';
import { computeSolarElevationDeg } from '../backend/src/services/benchmarkForecast.js';
import {
  computeSolarPosition,
  convertNwpToPvAcKw,
  transposeToPoa,
} from '../backend/src/services/solarPhysics.js';
import { solveDispatchHorizon } from '../backend/src/services/lpOptimizer.js';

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
};
const NIGHT_THRESHOLD_DEG = -2.0;
const COMMON_START_MS = Date.parse('2024-03-07T00:00:00Z');
const TEST_START_MS = Date.parse('2024-09-15T05:00:00Z');
const TEST_END_MS = Date.parse('2024-11-02T06:00:00Z');
const EXPECTED_TEST_HOURS = 1154;

const round2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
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

const TARIFF_FNS = {
  ca_tou: (tsIso) => {
    const lh = (new Date(tsIso).getUTCHours() - 7 + 24) % 24;
    return lh >= 16 && lh < 21 ? 0.18 : lh >= 21 ? 0.08 : 0.04;
  },
  flat_0_08: () => 0.08,
  steep_tou: (tsIso) => {
    const lh = (new Date(tsIso).getUTCHours() - 7 + 24) % 24;
    return lh >= 16 && lh < 21 ? 0.30 : lh >= 21 ? 0.08 : 0.02;
  },
};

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

const CASES = [
  { id: 'ref_phase6c', tariff: 'ca_tou', bess: { ...REF_BESS }, fullMatrix: true },
  { id: 'export_400kw', tariff: 'ca_tou', bess: { ...REF_BESS, maxGridExportKw: 400 }, addIconHd: true },
  { id: 'export_600kw', tariff: 'ca_tou', bess: { ...REF_BESS, maxGridExportKw: 600 }, addIconHd: true },
  { id: 'bess_500kwh', tariff: 'ca_tou', bess: { ...REF_BESS, capacityKwh: 500 } },
  { id: 'bess_2000kwh', tariff: 'ca_tou', bess: { ...REF_BESS, capacityKwh: 2000 } },
  { id: 'power_125kw', tariff: 'ca_tou', bess: { ...REF_BESS, maxChargeKw: 125, maxDischargeKw: 125 } },
  { id: 'power_500kw', tariff: 'ca_tou', bess: { ...REF_BESS, maxChargeKw: 500, maxDischargeKw: 500 } },
  { id: 'soc_init20_term80', tariff: 'ca_tou', bess: { ...REF_BESS, initialSocPct: 20, terminalSocTargetPct: 80 } },
  { id: 'soc_init80_term20', tariff: 'ca_tou', bess: { ...REF_BESS, initialSocPct: 80, terminalSocTargetPct: 20 } },
  { id: 'tariff_flat_0_08', tariff: 'flat_0_08', bess: { ...REF_BESS }, addIconHd: true },
  { id: 'tariff_steep_tou', tariff: 'steep_tou', bess: { ...REF_BESS }, addIconHd: true },
  { id: 'tariff_high_deg', tariff: 'ca_tou', bess: { ...REF_BESS, degradationCostPerKwh: 0.04 } },
];

// Exact instruction-for-instruction replica of `runRollingHorizonDispatch` (lines 590–775 of lpOptimizer.js)
// returning BOTH unrounded hourly net values AND rounded timeline-equivalent hourly net values.
async function replayRollingUnrounded({ realizedSteps, forecastProvider, bess, horizonHours = 24 }) {
  const N = realizedSteps.length;
  const {
    capacityKwh, maxChargeKw, maxDischargeKw, minSocPct, maxSocPct, initialSocPct,
    roundTripEfficiencyPct, maxGridImportKw, maxGridExportKw,
    degradationCostPerKwh, curtailmentPenaltyPerKwh, demandChargePerKwMonth,
    terminalSocTargetPct, enforceNoSimultaneous,
  } = bess;
  const selfDischargePerHour = DEFAULT_PHYSICS_PARAMS.battery.selfDischargePerHour;
  const exportTariffPerKwh = 0;
  const reserveEnergyKwh = 0;
  const oneWayEff = Math.sqrt(clamp(roundTripEfficiencyPct, 50, 99.9) / 100);
  const demandMonthWeight = N / (24 * 30);
  const effectiveMaxImport = maxGridImportKw === null || maxGridImportKw === undefined ? Infinity : Number(maxGridImportKw);
  const effectiveMaxExport = maxGridExportKw === null || maxGridExportKw === undefined ? Infinity : Number(maxGridExportKw);

  let socPct = initialSocPct;
  let realizedPeakKw = 0;
  let importEnergyCost = 0, exportRevenue = 0, degradationCost = 0, curtailmentPenaltyCost = 0;
  let totalCurtailmentKwh = 0;
  let solverFailures = 0;
  let totalViolations = 0;
  const unroundedHourlyNet = new Array(N);
  const roundedHourlyNet = new Array(N);

  for (let t = 0; t < N; t += 1) {
    const real = realizedSteps[t];
    const remainingH = Math.min(horizonHours, N - t);
    const fcSteps = forecastProvider(t, remainingH);

    const plan = await solveDispatchHorizon({
      steps: fcSteps,
      capacityKwh, maxChargeKw, maxDischargeKw, minSocPct, maxSocPct,
      initialSocPct: socPct,
      roundTripEfficiencyPct, selfDischargePerHour,
      maxGridImportKw, maxGridExportKw, exportTariffPerKwh,
      degradationCostPerKwh, curtailmentPenaltyPerKwh, demandChargePerKwMonth,
      demandChargeWeight: demandMonthWeight,
      existingBillingPeakKw: realizedPeakKw,
      terminalSocTargetPct: terminalSocTargetPct ?? initialSocPct,
      terminalConstraintMode: 'soft',
      terminalPenaltyPerKwh: 500,
      enforceNoSimultaneous,
      reserveEnergyKwh,
    });

    let requestedNetKw = 0;
    if (plan.feasible && plan.schedule.length > 0) {
      if (!plan.validation.valid) totalViolations += plan.validation.violations.length;
      requestedNetKw = plan.schedule[0].chargeKw - plan.schedule[0].dischargeKw;
    } else {
      solverFailures += 1;
    }

    let act = stepBatteryState({
      socPct,
      energyCapacityKwh: capacityKwh,
      ratedPowerKw: Math.max(maxChargeKw, maxDischargeKw),
      requestedNetKw: clamp(requestedNetKw, -maxDischargeKw, maxChargeKw),
      dtHours: 1, minSocPct, maxSocPct,
      chargeEfficiency: oneWayEff, dischargeEfficiency: oneWayEff,
      selfDischargePerHour,
    });

    let netWithBatt = real.loadKw - real.genKw + act.actualPowerKw;
    if (Number.isFinite(effectiveMaxImport) && netWithBatt > effectiveMaxImport + 1e-3) {
      const excessImportKw = netWithBatt - effectiveMaxImport;
      const emergencyReqKw = clamp(act.actualPowerKw - excessImportKw, -maxDischargeKw, maxChargeKw);
      act = stepBatteryState({
        socPct,
        energyCapacityKwh: capacityKwh,
        ratedPowerKw: Math.max(maxChargeKw, maxDischargeKw),
        requestedNetKw: emergencyReqKw,
        dtHours: 1, minSocPct, maxSocPct,
        chargeEfficiency: oneWayEff, dischargeEfficiency: oneWayEff,
        selfDischargePerHour,
      });
      netWithBatt = real.loadKw - real.genKw + act.actualPowerKw;
    }

    socPct = act.nextSocPct;
    const imp = Math.max(0, netWithBatt);
    const surplus = Math.max(0, -netWithBatt);
    const exp = Math.min(surplus, effectiveMaxExport);
    const curt = Math.max(0, surplus - exp);
    if (imp > realizedPeakKw) realizedPeakKw = imp;

    const impRate = Number(real.importRate ?? 8.2);
    const expRate = Number(real.exportRate ?? exportTariffPerKwh);
    const hImpCost = imp * impRate;
    const hExpRev = exp * expRate;
    const hDegCost = act.energyThroughputKwh * degradationCostPerKwh;
    const hCurtPen = curt * curtailmentPenaltyPerKwh;

    importEnergyCost += hImpCost;
    exportRevenue += hExpRev;
    degradationCost += hDegCost;
    curtailmentPenaltyCost += hCurtPen;
    totalCurtailmentKwh += curt;

    // Exact unrounded net value (demand charge is identically 0 for all Track A cases)
    unroundedHourlyNet[t] = hExpRev - hImpCost - hDegCost - hCurtPen;

    // Exact rounded timeline-equivalent net value (matching Stage 2C's `extractHourlyNetValue`)
    roundedHourlyNet[t] =
      round(exp, 2) * expRate -
      round(imp, 2) * impRate -
      Math.abs(round(act.actualPowerKw, 2)) * degradationCostPerKwh -
      round(curt, 2) * curtailmentPenaltyPerKwh;
  }

  const totalOperatingCost = importEnergyCost - exportRevenue + degradationCost + curtailmentPenaltyCost;
  return {
    netValueUsd: round(-totalOperatingCost, 2),
    unroundedNetValue: -totalOperatingCost,
    exportRevenueUsd: round(exportRevenue, 2),
    degradationCostUsd: round(degradationCost, 2),
    curtailmentPenaltyUsd: round(curtailmentPenaltyCost, 2),
    curtailmentKwh: round(totalCurtailmentKwh, 2),
    endSocPct: round(socPct, 2),
    solverFailures,
    validationViolations: totalViolations,
    unroundedHourlyNet,
    roundedHourlyNet,
  };
}

function buildSharedContext() {
  const pvByMs = new Map();
  for (const r of loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_hourly.csv'))) {
    const tsMs = Date.parse(r.ts);
    pvByMs.set(tsMs, {
      ts: r.ts, tsMs, powerKw: toOptNum(r.power_kw), isComplete: r.is_complete_hour === '1',
    });
  }
  const nwp6aByModel = Object.fromEntries(MODELS.map((m) => [m, new Map()]));
  for (const r of loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv'))) {
    const m = nwp6aByModel[r.model];
    if (!m) continue;
    m.set(Date.parse(r.valid_at), {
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
      issuedMs: Date.parse(r.issued_at),
      dniInstantWm2: toOptNum(r.dni_instant_wm2),
      dhiInstantWm2: toOptNum(r.dhi_instant_wm2),
      gtiInstantWm2: toOptNum(r.gti_instant_wm2),
    });
  }
  const getMergedNwp = (m, validMs) => {
    const a = nwp6aByModel[m].get(validMs), d = nwp6dByModel[m].get(validMs);
    return (!a || !d || a.issuedMs !== d.issuedMs) ? null : { ...a, ...d };
  };
  const hasValidLegacy6aNwp = (n) => Boolean(
    n && Number.isFinite(n.ghiInstantWm2) && Number.isFinite(n.ghiWm2) && Number.isFinite(n.dniWm2) &&
    Number.isFinite(n.dhiWm2) && Number.isFinite(n.ambientTempC) && Number.isFinite(n.cloudCoverPct) && Number.isFinite(n.windSpeed10mMs)
  );
  const computeStrictPoa = (tsMs, n, poaModel) => {
    if (!n || !Number.isFinite(n.ghiInstantWm2) || !Number.isFinite(n.dniInstantWm2) || !Number.isFinite(n.dhiInstantWm2)) return null;
    if (n.ghiInstantWm2 < 0 || n.dniInstantWm2 < 0 || n.dhiInstantWm2 < 0) return null;
    const sp = computeSolarPosition(tsMs, SITE_CONFIG.latitude, SITE_CONFIG.longitude);
    return transposeToPoa({
      ghiWm2: n.ghiInstantWm2, dniWm2: n.dniInstantWm2, dhiWm2: n.dhiInstantWm2,
      solarPos: sp, tiltDeg: SITE_CONFIG.tiltDeg, surfaceAzimuthDeg: SITE_CONFIG.surfaceAzimuthDeg,
      albedo: SITE_CONFIG.albedo, model: poaModel, dayOfYear: sp.dayOfYear,
    });
  };
  const preTestTimes = [...pvByMs.keys()].filter((ms) => ms >= COMMON_START_MS && ms < TEST_START_MS).sort((a, b) => a - b);
  const trainCutoffMs = preTestTimes[Math.floor(preTestTimes.length * 0.75)];
  const trainTimes = preTestTimes.filter((ms) => ms <= trainCutoffMs);
  const acCeilingKw = round2(Math.max(...trainTimes.map((ms) => pvByMs.get(ms)).filter((r) => r?.isComplete && Number.isFinite(r.powerKw)).map((r) => r.powerKw)));
  const clampSolar = (rawPred, targetMs, ceil = SITE_CONFIG.dcCapacityKw * 1.1) =>
    computeSolarElevationDeg(targetMs, SITE_CONFIG.latitude, SITE_CONFIG.longitude) < NIGHT_THRESHOLD_DEG ? 0 : clamp(rawPred, 0, ceil);

  const models = {};
  for (const m of MODELS) {
    const fitDerate = (poaFn) => {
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
    const derateIso = fitDerate((ts, n) => computeStrictPoa(ts, n, 'isotropic')?.poaTotalWm2);
    const derateHd = fitDerate((ts, n) => computeStrictPoa(ts, n, 'hay_davies')?.poaTotalWm2);
    const derateGti = fitDerate((ts, n) => (Number.isFinite(n.gtiInstantWm2) && n.gtiInstantWm2 >= 0 ? n.gtiInstantWm2 : NaN));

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
        px.push(feat); py.push(tRow.powerKw); rows.push({ targetMs, feat, y: tRow.powerKw });
      }
      const model = fitRidgeRegression(px, py, 1.5);
      let resSum = 0;
      for (const r of rows) resSum += r.y - clampSolar(model.predict(r.feat), r.targetMs, acCeilingKw);
      return { model, postClampBiasKw: round4(resSum / rows.length) };
    };
    const ridgeIso = trainPoaRidge('isotropic', derateIso);
    const ridgeHd = trainPoaRidge('hay_davies', derateHd);

    const testPreds = {
      raw_ghi_ridge: [], physics_isotropic: [], physics_hay_davies: [], open_meteo_gti_phys: [],
      physics_ridge_iso: [], physics_ridge_hd: [], physics_ridge_hd_bias_corr: [],
    };
    const issuedMsArr = [];
    for (let tsMs = TEST_START_MS; tsMs <= TEST_END_MS; tsMs += HOUR_MS) {
      const lag24 = pvByMs.get(tsMs - 24 * HOUR_MS)?.powerKw ?? 0;
      const lag168 = pvByMs.get(tsMs - 168 * HOUR_MS)?.powerKw ?? lag24;
      const ma24 = meanOfValidWindow(pvByMs, tsMs - 24 * HOUR_MS, 24, 20) ?? lag24;
      const n = getMergedNwp(m, tsMs);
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
      testPreds.physics_ridge_iso.push(clampSolar(ridgeIso.model.predict([cIso.acPowerKw, pIso.poaTotalWm2, cIso.cellTempC, pIso.poaTotalWm2 * cIso.cellTempC * 0.01, n.cloudCoverPct, n.windSpeed10mMs, lag24, lag168, ma24, ...calendarFeatures(tsMs)]), tsMs, acCeilingKw));
      const hdPred = clampSolar(ridgeHd.model.predict([cHd.acPowerKw, pHd.poaTotalWm2, cHd.cellTempC, pHd.poaTotalWm2 * cHd.cellTempC * 0.01, n.cloudCoverPct, n.windSpeed10mMs, lag24, lag168, ma24, ...calendarFeatures(tsMs)]), tsMs, acCeilingKw);
      testPreds.physics_ridge_hd.push(hdPred);
      testPreds.physics_ridge_hd_bias_corr.push(clampSolar(hdPred + ridgeHd.postClampBiasKw, tsMs, acCeilingKw));
    }
    models[m] = { issuedMsArr, testPreds };
  }

  const testTimes = [], actualKw = [], naivePreds = [];
  for (let tsMs = TEST_START_MS; tsMs <= TEST_END_MS; tsMs += HOUR_MS) {
    const row = pvByMs.get(tsMs);
    testTimes.push(tsMs);
    actualKw.push(row.powerKw);
    naivePreds.push(pvByMs.get(tsMs - 24 * HOUR_MS)?.powerKw ?? 0);
  }
  assert.equal(testTimes.length, EXPECTED_TEST_HOURS);
  return { testTimes, actualKw, naivePreds, models };
}

function getStrategiesForCase(c) {
  if (c.fullMatrix) {
    const list = [{ id: 'seasonal_naive_24h', type: 'naive', model: null }];
    for (const m of MODELS) {
      list.push(
        { id: `raw_ghi_ridge_${m}`, type: 'nwp', key: 'raw_ghi_ridge', model: m },
        { id: `physics_isotropic_${m}`, type: 'nwp', key: 'physics_isotropic', model: m },
        { id: `physics_hay_davies_${m}`, type: 'nwp', key: 'physics_hay_davies', model: m },
        { id: `open_meteo_gti_phys_${m}`, type: 'nwp', key: 'open_meteo_gti_phys', model: m },
        { id: `physics_ridge_iso_${m}`, type: 'nwp', key: 'physics_ridge_iso', model: m },
        { id: `physics_ridge_hd_${m}`, type: 'nwp', key: 'physics_ridge_hd', model: m },
        { id: `physics_ridge_hd_bias_corr_${m}`, type: 'nwp', key: 'physics_ridge_hd_bias_corr', model: m },
      );
    }
    return list;
  }
  const list = [
    { id: 'seasonal_naive_24h', type: 'naive', model: null },
    { id: 'raw_ghi_ridge_ecmwf_ifs025', type: 'nwp', key: 'raw_ghi_ridge', model: 'ecmwf_ifs025' },
    { id: 'physics_isotropic_ecmwf_ifs025', type: 'nwp', key: 'physics_isotropic', model: 'ecmwf_ifs025' },
    { id: 'physics_hay_davies_ecmwf_ifs025', type: 'nwp', key: 'physics_hay_davies', model: 'ecmwf_ifs025' },
    { id: 'physics_ridge_hd_ecmwf_ifs025', type: 'nwp', key: 'physics_ridge_hd', model: 'ecmwf_ifs025' },
  ];
  if (c.addIconHd) list.push({ id: 'physics_hay_davies_icon_seamless', type: 'nwp', key: 'physics_hay_davies', model: 'icon_seamless' });
  return list;
}

function aggregateDailyBlocks(hourlyA, hourlyB) {
  const fullDays = Math.floor(hourlyA.length / 24);
  const daily = new Array(fullDays);
  for (let d = 0; d < fullDays; d += 1) {
    let s = 0;
    for (let h = 0; h < 24; h += 1) s += hourlyA[d * 24 + h] - hourlyB[d * 24 + h];
    daily[d] = s;
  }
  let tail = 0;
  for (let i = fullDays * 24; i < hourlyA.length; i += 1) tail += hourlyA[i] - hourlyB[i];
  return { daily, tail };
}

async function runWorkerCase(caseId) {
  const c = CASES.find((x) => x.id === caseId);
  assert.ok(c);
  const ctx = buildSharedContext();
  const orig = JSON.parse(fs.readFileSync(path.resolve('data/benchmarks/phase6d_stage2c_robustness_results.json'), 'utf8')).cases[caseId];
  const tariffFn = TARIFF_FNS[c.tariff];
  const realizedSteps = ctx.testTimes.map((tsMs, i) => {
    const tsIso = new Date(tsMs).toISOString();
    const exp = tariffFn(tsIso);
    return { ts: tsIso, tsMs, genKw: ctx.actualKw[i], loadKw: 0, importRate: round4(exp + 0.03), exportRate: exp };
  });

  const strats = getStrategiesForCase(c);
  const rawById = {};
  const parityById = {};

  for (const st of strats) {
    const predArr = st.type === 'naive' ? ctx.naivePreds : ctx.models[st.model].testPreds[st.key];
    const issuedArr = st.type === 'naive' ? null : ctx.models[st.model].issuedMsArr;
    const provider = (t, h) => {
      const originMs = realizedSteps[t].tsMs;
      const out = [];
      for (let k = 0; k < h; k += 1) {
        const sr = realizedSteps[t + k];
        assert.equal(sr.tsMs, originMs + k * HOUR_MS);
        if (issuedArr) assert.ok(issuedArr[t + k] <= originMs);
        out.push({ ts: sr.ts, genKw: predArr[t + k], loadKw: 0, importRate: sr.importRate, exportRate: sr.exportRate });
      }
      return out;
    };

    const rep = await replayRollingUnrounded({ realizedSteps, forecastProvider: provider, bess: c.bess });
    rawById[st.id] = rep;

    const refOrig = orig.strategies[st.id];
    const netDiff = Math.round((rep.netValueUsd - refOrig.netValueUsd) * 100) / 100;
    const curtDiff = Math.round((rep.curtailmentKwh - refOrig.curtailmentKwh) * 100) / 100;
    const socDiff = Math.round((rep.endSocPct - refOrig.endSocPct) * 100) / 100;
    parityById[st.id] = {
      originalNetValueUsd: refOrig.netValueUsd,
      replayNetValueUsd: rep.netValueUsd,
      replayParityDiffUsd: netDiff,
      originalCurtailmentKwh: refOrig.curtailmentKwh,
      replayCurtailmentKwh: rep.curtailmentKwh,
      curtailmentDiffKwh: curtDiff,
      endSocDiffPct: socDiff,
      exactMatch: netDiff === 0 && curtDiff === 0 && socDiff === 0,
    };
  }

  const dailyBlocks = [];
  for (let d = 0; d < 48; d += 1) {
    dailyBlocks.push({
      blockIndex: d,
      fromUtc: realizedSteps[d * 24].ts,
      toUtc: realizedSteps[d * 24 + 23].ts,
      hours: 24,
    });
  }
  const tail2hBlock = {
    fromUtc: realizedSteps[48 * 24].ts,
    toUtc: realizedSteps[48 * 24 + 1].ts,
    hours: 2,
  };

  const comparisons = [];
  const naiveRep = rawById.seasonal_naive_24h;
  for (const st of strats) {
    if (st.id === 'seasonal_naive_24h') continue;
    const cand = rawById[st.id];
    const un = aggregateDailyBlocks(cand.unroundedHourlyNet, naiveRep.unroundedHourlyNet);
    const rd = aggregateDailyBlocks(cand.roundedHourlyNet, naiveRep.roundedHourlyNet);
    const origDelta = orig.strategies[st.id].deltaVsNaiveUsd;
    const sumUn = un.daily.reduce((s, x) => s + x, 0) + un.tail;
    comparisons.push({
      caseId,
      family: c.fullMatrix ? 'familyA_primary_refVsNaive' : 'familyC_exploratory_sensitivityVsNaive',
      strategyId: st.id,
      comparatorId: 'seasonal_naive_24h',
      unroundedDailyDeltas: un.daily,
      roundedDailyDeltas: rd.daily.map((x) => Math.round(x * 1e6) / 1e6),
      tail2hUnroundedDeltaUsd: un.tail,
      tail2hRoundedDeltaUsd: Math.round(rd.tail * 1e6) / 1e6,
      sumUnroundedDailyUsd: Math.round(sumUn * 1e6) / 1e6,
      sumRoundedDailyUsd: Math.round((rd.daily.reduce((s, x) => s + x, 0) + rd.tail) * 1e6) / 1e6,
      originalAggregateDeltaUsd: origDelta,
      replayDeltaParityDiffUsd: Math.round((sumUn - origDelta) * 10000) / 10000,
    });

    if (c.fullMatrix && st.model && !st.id.startsWith('raw_ghi_ridge_')) {
      const rawId = `raw_ghi_ridge_${st.model}`;
      const rawRep = rawById[rawId];
      const unR = aggregateDailyBlocks(cand.unroundedHourlyNet, rawRep.unroundedHourlyNet);
      const rdR = aggregateDailyBlocks(cand.roundedHourlyNet, rawRep.roundedHourlyNet);
      const origR = orig.statsVsRawGhi[st.id].totalDeltaUsd;
      const sumUnR = unR.daily.reduce((s, x) => s + x, 0) + unR.tail;
      comparisons.push({
        caseId,
        family: 'familyB_primary_refVsRawGhi',
        strategyId: st.id,
        comparatorId: rawId,
        unroundedDailyDeltas: unR.daily,
        roundedDailyDeltas: rdR.daily.map((x) => Math.round(x * 1e6) / 1e6),
        tail2hUnroundedDeltaUsd: unR.tail,
        tail2hRoundedDeltaUsd: Math.round(rdR.tail * 1e6) / 1e6,
        sumUnroundedDailyUsd: Math.round(sumUnR * 1e6) / 1e6,
        sumRoundedDailyUsd: Math.round((rdR.daily.reduce((s, x) => s + x, 0) + rdR.tail) * 1e6) / 1e6,
        originalAggregateDeltaUsd: origR,
        replayDeltaParityDiffUsd: Math.round((sumUnR - origR) * 10000) / 10000,
      });
    }
  }

  return { caseId, dailyBlocks, tail2hBlock, strategyParity: parityById, comparisons };
}

const wIdx = process.argv.indexOf('--worker-case');
if (wIdx >= 0) {
  const caseId = process.argv[wIdx + 1];
  const outFile = process.argv[process.argv.indexOf('--out') + 1];
  const data = await runWorkerCase(caseId);
  fs.writeFileSync(outFile, JSON.stringify(data));
  process.exit(0);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridlens-2cr1-export-'));
const maxWorkers = Math.min(6, Math.max(1, os.cpus().length - 1));
console.log(`Exporting unrounded 48-day paired deltas for ${CASES.length} cases across ${maxWorkers} workers...`);
const t0 = performance.now();
const queue = [...CASES];
const byCase = {};

async function next() {
  while (queue.length > 0) {
    const c = queue.shift();
    const outFile = path.join(tmpDir, `${c.id}.json`);
    const ts = performance.now();
    await new Promise((resolve, reject) => {
      const ch = spawn(process.execPath, [process.argv[1], '--worker-case', c.id, '--out', outFile], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      ch.stderr.on('data', (d) => { err += d.toString(); });
      ch.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Worker ${c.id} exit ${code}: ${err}`))));
    });
    byCase[c.id] = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    const allExact = Object.values(byCase[c.id].strategyParity).every((p) => p.exactMatch);
    const maxDiff = Math.max(...Object.values(byCase[c.id].strategyParity).map((p) => Math.abs(p.replayParityDiffUsd)));
    console.log(`  done: ${c.id} (${((performance.now() - ts) / 1000).toFixed(1)}s, exactMatch=${allExact}, maxNetDiffUsd=${maxDiff})`);
  }
}

await Promise.all(Array.from({ length: maxWorkers }, () => next()));
fs.rmSync(tmpDir, { recursive: true, force: true });

const allComparisons = CASES.flatMap((c) => byCase[c.id].comparisons);
const allParity = CASES.flatMap((c) => Object.entries(byCase[c.id].strategyParity).map(([sid, p]) => ({ caseId: c.id, strategyId: sid, ...p })));
const maxNetParityDiff = Math.max(...allParity.map((p) => Math.abs(p.replayParityDiffUsd)));
const exactMatches = allParity.filter((p) => p.exactMatch).length;

const artifact = {
  schemaVersion: '1.0.0',
  phase: '6D-Stage2C-r1-daily-deltas',
  generatedAt: new Date().toISOString(),
  elapsedSeconds: round2((performance.now() - t0) / 1000),
  provenance: {
    sourceStage2CCommit: '53cf0ef (tag: checkpoint-phase6d-2c)',
    sourceStage2CJson: 'data/benchmarks/phase6d_stage2c_robustness_results.json',
    recoveryMethod: 'deterministic_export_only_replay',
    reason: 'No temporary worker outputs remained in os.tmpdir() and source Stage 2C JSON persisted summary statistics only (zero arrays of length >= 10).',
    solverCodeModified: false,
    originalStage2CJsonModified: false,
    exactStrategyParityCount: `${exactMatches}/${allParity.length}`,
    maxAbsoluteNetValueDiffUsd: maxNetParityDiff,
  },
  timeline: {
    testStartUtc: new Date(TEST_START_MS).toISOString(),
    testEndUtc: new Date(TEST_END_MS).toISOString(),
    totalHours: EXPECTED_TEST_HOURS,
    completeDailyBlockCount: 48,
    dailyBlocks: byCase.ref_phase6c.dailyBlocks,
    excludedTail2hBlock: byCase.ref_phase6c.tail2hBlock,
    note: 'The 48 daily blocks are consecutive 24-hour UTC-anchored replay blocks (t=24d..24d+23). Final 2 hours are recorded separately as tail2hUnroundedDeltaUsd / tail2hRoundedDeltaUsd.',
  },
  parityByCase: Object.fromEntries(CASES.map((c) => [c.id, byCase[c.id].strategyParity])),
  comparisonCount: allComparisons.length,
  comparisons: allComparisons,
};

const outPath = path.resolve('data/benchmarks/phase6d_stage2c_r1_daily_deltas.json');
fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2));
console.log(`\nEXPORT COMPLETE in ${artifact.elapsedSeconds}s -> ${outPath}`);
console.log(`Parity: ${exactMatches}/${allParity.length} exact matches, max |diff| = $${maxNetParityDiff}`);
