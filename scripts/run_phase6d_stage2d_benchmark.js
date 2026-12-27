/**
 * Phase 6D Stage 2D — Regime-Aware Solar Forecasting & Battery Dispatch Intelligence
 *
 * Strictly read-only with respect to ALL earlier artifacts (Phase 5–6D Stage 2C-r1),
 * `solarPhysics.js`, `forecasting.js`, `lpOptimizer.js`, and live Track B.
 *
 * Workstreams executed:
 *  A. Retrospective vs. causal solar operating regime intelligence (zero leakage).
 *  B. Regime-aware forecasting benchmark (8 models x 3 NWP centers, cross-season val vs test,
 *     per-regime errors, high-output >500 kW export-limit P/R/F1, regime conformal 90% PICP).
 *  C. Dispatch decision intelligence & regret analysis across 4 battery/export regimes
 *     (ref_phase6c, bess_2000kwh, export_400kw, power_125kw) including reserve-aware check,
 *     sign-flips, SoC trajectories, pre-peak 16:00 PDT SoC diagnosis, and regime regret breakdown.
 *  D. Paired statistical evaluation ($0.01/day unrounded Wilcoxon + Sign + Holm-Bonferroni +
 *     L=3,5,7 circular/non-circular MBB + lag-1 autocorrelation).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { clamp, DEFAULT_PHYSICS_PARAMS, round, stepBatteryState } from '../backend/src/services/physics.js';
import { computeForecastMetrics, fitRidgeRegression } from '../backend/src/services/forecasting.js';
import { computeSolarElevationDeg } from '../backend/src/services/benchmarkForecast.js';
import { computeSolarPosition, convertNwpToPvAcKw, transposeToPoa } from '../backend/src/services/solarPhysics.js';
import {
  classifyCausalForecastRegime,
  classifyRetrospectiveRegime,
  DEFAULT_REGIME_THRESHOLDS,
} from '../backend/src/services/solarRegimes.js';
import {
  fitRegimeConformalIntervals,
  fitRegimeMoERidge,
  fitValidationRegimeGate,
} from '../backend/src/services/regimeForecasting.js';
import { solveDispatchHorizon } from '../backend/src/services/lpOptimizer.js';
import {
  holmBonferroni,
  lag1Autocorrelation,
  movingBlockBootstrap,
  signTest,
  wilcoxonSignedRank,
} from './lib/stage2c_r1_stats_lib.js';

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
const EXPORT_CAP_REF_KW = 500;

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

function localPdtHour(tsMs) {
  return (new Date(tsMs).getUTCHours() - 7 + 24) % 24;
}

function getCaExportTariffUsd(tsIso) {
  const lh = (new Date(tsIso).getUTCHours() - 7 + 24) % 24;
  return lh >= 16 && lh < 21 ? 0.18 : lh >= 21 ? 0.08 : 0.04;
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

const DISPATCH_CASES = [
  { id: 'ref_phase6c', label: 'Reference (1000 kWh / 250 kW / 500 kW exp)', bess: { ...REF_BESS } },
  { id: 'bess_2000kwh', label: 'Large Storage (2000 kWh / 250 kW / 500 kW exp — Stage 2C reversal)', bess: { ...REF_BESS, capacityKwh: 2000 } },
  { id: 'export_400kw', label: 'Tight Export (1000 kWh / 250 kW / 400 kW exp)', bess: { ...REF_BESS, maxGridExportKw: 400 } },
  { id: 'power_125kw', label: 'Power-Limited (1000 kWh / 125 kW / 500 kW exp)', bess: { ...REF_BESS, maxChargeKw: 125, maxDischargeKw: 125 } },
];

// =========================================================================
// Load data & build all Stage 2D forecasts (strictly purged train/val/test)
// =========================================================================
function buildStage2DContext() {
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
    });
  }

  const nwp6a = Object.fromEntries(MODELS.map((m) => [m, new Map()]));
  for (const r of loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv'))) {
    const map = nwp6a[r.model];
    if (!map) continue;
    map.set(Date.parse(r.valid_at), {
      issuedMs: Date.parse(r.issued_at), validMs: Date.parse(r.valid_at),
      ghiWm2: toOptNum(r.ghi_wm2), ghiInstantWm2: toOptNum(r.ghi_instant_wm2),
      dniWm2: toOptNum(r.dni_wm2), dhiWm2: toOptNum(r.dhi_wm2),
      ambientTempC: toOptNum(r.ambient_temp_c), cloudCoverPct: toOptNum(r.cloud_cover_pct),
      windSpeed10mMs: toOptNum(r.wind_speed_10m_ms),
    });
  }

  const nwp6d = Object.fromEntries(MODELS.map((m) => [m, new Map()]));
  for (const r of loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_nwp_phase6d_instant.csv'))) {
    const map = nwp6d[r.model];
    if (!map) continue;
    map.set(Date.parse(r.valid_at), {
      issuedMs: Date.parse(r.issued_at),
      dniInstantWm2: toOptNum(r.dni_instant_wm2),
      dhiInstantWm2: toOptNum(r.dhi_instant_wm2),
      gtiInstantWm2: toOptNum(r.gti_instant_wm2),
    });
  }

  const getMerged = (m, tsMs) => {
    const a = nwp6a[m].get(tsMs), d = nwp6d[m].get(tsMs);
    return (!a || !d || a.issuedMs !== d.issuedMs) ? null : { ...a, ...d };
  };
  const hasValid6a = (n) => Boolean(
    n && Number.isFinite(n.ghiInstantWm2) && Number.isFinite(n.ghiWm2) && Number.isFinite(n.dniWm2) &&
    Number.isFinite(n.dhiWm2) && Number.isFinite(n.ambientTempC) && Number.isFinite(n.cloudCoverPct) && Number.isFinite(n.windSpeed10mMs)
  );
  const strictPoa = (tsMs, n, model) => {
    if (!n || !Number.isFinite(n.ghiInstantWm2) || !Number.isFinite(n.dniInstantWm2) || !Number.isFinite(n.dhiInstantWm2)) return null;
    if (n.ghiInstantWm2 < 0 || n.dniInstantWm2 < 0 || n.dhiInstantWm2 < 0) return null;
    const sp = computeSolarPosition(tsMs, SITE_CONFIG.latitude, SITE_CONFIG.longitude);
    return { ...transposeToPoa({ ghiWm2: n.ghiInstantWm2, dniWm2: n.dniInstantWm2, dhiWm2: n.dhiInstantWm2, solarPos: sp, tiltDeg: SITE_CONFIG.tiltDeg, surfaceAzimuthDeg: SITE_CONFIG.surfaceAzimuthDeg, albedo: SITE_CONFIG.albedo, model, dayOfYear: sp.dayOfYear }), solarPos: sp };
  };

  // Purged 3-way chronological splits (identical to Stage 2B/2C)
  const preTestTimes = [...pvByMs.keys()].filter((ms) => ms >= COMMON_START_MS && ms < TEST_START_MS).sort((a, b) => a - b);
  const trainCutoffMs = preTestTimes[Math.floor(preTestTimes.length * 0.75)];
  const trainTimes = preTestTimes.filter((ms) => ms <= trainCutoffMs);
  const valTimes = preTestTimes.filter((ms) => ms > trainCutoffMs + 24 * HOUR_MS && ms < TEST_START_MS);
  const testTimes = [];
  for (let tsMs = TEST_START_MS; tsMs <= TEST_END_MS; tsMs += HOUR_MS) testTimes.push(tsMs);
  assert.equal(testTimes.length, EXPECTED_TEST_HOURS);
  assert.ok(trainTimes[trainTimes.length - 1] < valTimes[0] - 24 * HOUR_MS, 'Train/Val purge violated!');
  assert.ok(valTimes[valTimes.length - 1] < testTimes[0], 'Val/Test boundary violated!');

  const acCeilingKw = round2(Math.max(...trainTimes.map((ms) => pvByMs.get(ms)).filter((r) => r?.isComplete && Number.isFinite(r.powerKw)).map((r) => r.powerKw)));
  const clampSolar = (raw, tsMs, ceil = SITE_CONFIG.dcCapacityKw * 1.1) =>
    computeSolarElevationDeg(tsMs, SITE_CONFIG.latitude, SITE_CONFIG.longitude) < NIGHT_THRESHOLD_DEG ? 0 : clamp(raw, 0, ceil);

  // Train history-only Ridge
  const hx = [], hy = [];
  for (const tsMs of trainTimes) {
    const tRow = pvByMs.get(tsMs), oRow = pvByMs.get(tsMs - 24 * HOUR_MS), b168 = pvByMs.get(tsMs - 168 * HOUR_MS);
    const ma24 = meanOfValidWindow(pvByMs, tsMs - 24 * HOUR_MS, 24, 20);
    if (!tRow?.isComplete || !oRow?.isComplete || !b168?.isComplete || ma24 === null) continue;
    hx.push([oRow.powerKw, b168.powerKw, ma24, ...calendarFeatures(tsMs)]);
    hy.push(tRow.powerKw);
  }
  const histModel = fitRidgeRegression(hx, hy, 1.5);

  const eventStats = (actuals, preds, thresh) => {
    let tp = 0, fp = 0, fn = 0, biasSum = 0;
    for (let i = 0; i < actuals.length; i += 1) {
      const a = actuals[i] > thresh, p = preds[i] > thresh;
      if (a) { biasSum += preds[i] - actuals[i]; if (p) tp += 1; else fn += 1; }
      else if (p) fp += 1;
    }
    const pr = tp + fp > 0 ? tp / (tp + fp) : null;
    const rc = tp + fn > 0 ? tp / (tp + fn) : null;
    const f1 = pr !== null && rc !== null && pr + rc > 0 ? (2 * pr * rc) / (pr + rc) : null;
    return { thresholdKw: thresh, actualCount: tp + fn, tp, fp, fn, precision: pr !== null ? round4(pr) : null, recall: rc !== null ? round4(rc) : null, f1: f1 !== null ? round4(f1) : null, eventBiasKw: tp + fn > 0 ? round2(biasSum / (tp + fn)) : null };
  };

  // Retrospective regime counts on val & test (using ecmwf ghi for clearness tie-break)
  const buildRetroLabels = (times) => times.map((tsMs) => {
    const pv = pvByMs.get(tsMs);
    const prevPv = pvByMs.get(tsMs - HOUR_MS);
    const n = getMerged('ecmwf_ifs025', tsMs);
    const sp = computeSolarPosition(tsMs, SITE_CONFIG.latitude, SITE_CONFIG.longitude);
    return classifyRetrospectiveRegime({
      obsPowerKw: pv?.powerKw,
      obsPoaWm2: pv?.hasIrradiance ? pv.poaWm2 : null,
      prevObsPoaWm2: prevPv?.hasIrradiance ? prevPv.poaWm2 : null,
      nwpGhiForClearnessWm2: n?.ghiInstantWm2 ?? null,
      nwpCloudCoverPct: n?.cloudCoverPct ?? null,
      solarPos: sp,
      ratedDcKw: SITE_CONFIG.dcCapacityKw,
      exportCapKw: EXPORT_CAP_REF_KW,
      localHour: localPdtHour(tsMs),
    });
  });

  const testRetro = buildRetroLabels(testTimes);
  const valRetro = buildRetroLabels(valTimes);
  const countBy = (arr, fn) => arr.reduce((acc, x) => { const k = fn(x); acc[k] = (acc[k] || 0) + 1; return acc; }, {});

  const modelsOut = {};
  const modelPredsForDispatch = {};

  for (const m of MODELS) {
    const fitDerate = (poaModel) => {
      let num = 0, den = 0;
      for (const tsMs of trainTimes) {
        const pv = pvByMs.get(tsMs), n = getMerged(m, tsMs);
        if (!pv?.isComplete || !n || n.issuedMs > tsMs - 24 * HOUR_MS || !Number.isFinite(n.ambientTempC) || !Number.isFinite(n.windSpeed10mMs)) continue;
        const p = strictPoa(tsMs, n, poaModel);
        if (!p?.isValid || p.isNight) continue;
        const conv = convertNwpToPvAcKw({ poaWm2: p.poaTotalWm2, ambientTempC: n.ambientTempC, windSpeedMs: n.windSpeed10mMs, dcCapacityKw: SITE_CONFIG.dcCapacityKw, acCeilingKw: SITE_CONFIG.dcCapacityKw * 2, systemDerate: 1.0, tempModel: 'faiman' });
        if (conv.acPreClipKw < 20 || pv.powerKw >= acCeilingKw * 0.95) continue;
        num += conv.acPreClipKw * pv.powerKw;
        den += conv.acPreClipKw * conv.acPreClipKw;
      }
      return round4(den > 0 ? clamp(num / den, 0.5, 1.25) : 1.0);
    };

    const derateIso = fitDerate('isotropic');
    const derateHd = fitDerate('hay_davies');

    // Helper building causal row for any timestamp (strictly originMs <= tsMs - 24h inputs!)
    const buildRow = (tsMs) => {
      const pv = pvByMs.get(tsMs);
      const oRow = pvByMs.get(tsMs - 24 * HOUR_MS);
      const b168 = pvByMs.get(tsMs - 168 * HOUR_MS);
      const ma24 = meanOfValidWindow(pvByMs, tsMs - 24 * HOUR_MS, 24, 20);
      const n = getMerged(m, tsMs);
      const prevN = getMerged(m, tsMs - HOUR_MS);
      if (!pv?.isComplete || !oRow?.isComplete || !b168?.isComplete || ma24 === null || !n || !hasValid6a(n)) return null;
      assert.ok(n.issuedMs <= tsMs - 24 * HOUR_MS, `Non-causal NWP at ${new Date(tsMs).toISOString()}`);
      const pIso = strictPoa(tsMs, n, 'isotropic');
      const pHd = strictPoa(tsMs, n, 'hay_davies');
      if (!pIso?.isValid || !pHd?.isValid) return null;
      const prevHd = prevN && prevN.issuedMs <= tsMs - 24 * HOUR_MS ? strictPoa(tsMs - HOUR_MS, prevN, 'hay_davies') : null;
      const cIso = convertNwpToPvAcKw({ poaWm2: pIso.poaTotalWm2, ambientTempC: n.ambientTempC, windSpeedMs: n.windSpeed10mMs, dcCapacityKw: SITE_CONFIG.dcCapacityKw, acCeilingKw, systemDerate: derateIso, tempModel: 'faiman' });
      const cHd = convertNwpToPvAcKw({ poaWm2: pHd.poaTotalWm2, ambientTempC: n.ambientTempC, windSpeedMs: n.windSpeed10mMs, dcCapacityKw: SITE_CONFIG.dcCapacityKw, acCeilingKw, systemDerate: derateHd, tempModel: 'faiman' });
      const causalReg = classifyCausalForecastRegime({
        forecastGhiWm2: n.ghiInstantWm2,
        forecastPoaWm2: pHd.poaTotalWm2,
        prevForecastPoaWm2: prevHd?.isValid ? prevHd.poaTotalWm2 : null,
        forecastCloudCoverPct: n.cloudCoverPct,
        forecastBaseAcKw: cHd.acPowerKw,
        solarPos: pHd.solarPos,
        ratedDcKw: SITE_CONFIG.dcCapacityKw,
        exportCapKw: EXPORT_CAP_REF_KW,
        localHour: localPdtHour(tsMs),
      });
      const cal = calendarFeatures(tsMs);
      const prev1h = pvByMs.get(tsMs - HOUR_MS)?.powerKw ?? oRow.powerKw;
      return {
        tsMs,
        issuedMs: n.issuedMs,
        y: pv.powerKw,
        persist1h: prev1h,
        naive24: oRow.powerKw,
        bucket: causalReg.routingBucket,
        causalReg,
        histFeat: [oRow.powerKw, b168.powerKw, ma24, ...cal],
        rawFeat: [n.ghiInstantWm2, n.ghiWm2, n.dniWm2, n.dhiWm2, n.ambientTempC, n.cloudCoverPct, n.windSpeed10mMs, n.ghiInstantWm2 * n.ambientTempC * 0.01, oRow.powerKw, b168.powerKw, ma24, ...cal],
        isoFeat: [cIso.acPowerKw, pIso.poaTotalWm2, cIso.cellTempC, pIso.poaTotalWm2 * cIso.cellTempC * 0.01, n.cloudCoverPct, n.windSpeed10mMs, oRow.powerKw, b168.powerKw, ma24, ...cal],
        hdFeat: [cHd.acPowerKw, pHd.poaTotalWm2, cHd.cellTempC, pHd.poaTotalWm2 * cHd.cellTempC * 0.01, n.cloudCoverPct, n.windSpeed10mMs, oRow.powerKw, b168.powerKw, ma24, ...cal],
        physHdAcKw: cHd.acPowerKw,
      };
    };

    const trRows = trainTimes.map(buildRow).filter(Boolean);
    const vaRows = valTimes.map(buildRow).filter(Boolean);
    const teRows = testTimes.map(buildRow);
    assert.ok(teRows.every(Boolean), `Missing test row in ${m}`);

    // Fit all models STRICTLY on `trRows`
    const rawRidge = fitRidgeRegression(trRows.map((r) => r.rawFeat), trRows.map((r) => r.y), 1.5);
    const isoRidge = fitRidgeRegression(trRows.map((r) => r.isoFeat), trRows.map((r) => r.y), 1.5);
    const hdRidge = fitRidgeRegression(trRows.map((r) => r.hdFeat), trRows.map((r) => r.y), 1.5);
    const moeHd = fitRegimeMoERidge({ trainRows: trRows.map((r) => ({ bucket: r.bucket, feat: r.hdFeat, y: r.y })), lambda: 1.5, minRegimeSamples: 60 });

    // Validation predictions -> regime-gated blend + regime-conditional conformal 90% intervals
    const vaHdPreds = vaRows.map((r) => clampSolar(hdRidge.predict(r.hdFeat), r.tsMs, acCeilingKw));
    const vaMoePreds = vaRows.map((r) => clampSolar(moeHd.predict({ bucket: r.bucket, feat: r.hdFeat }), r.tsMs, acCeilingKw));

    const gateHdNaive = fitValidationRegimeGate({
      valRows: vaRows.map((r, i) => ({ bucket: r.bucket, candidatePred: vaHdPreds[i], fallbackPred: r.naive24, y: r.y })),
      minValSamples: 25,
    });
    const gateHdIso = fitValidationRegimeGate({
      valRows: vaRows.map((r, i) => ({ bucket: r.bucket, candidatePred: vaHdPreds[i], fallbackPred: clampSolar(isoRidge.predict(r.isoFeat), r.tsMs, acCeilingKw), y: r.y })),
      minValSamples: 25,
    });

    const confGlobalHd = fitRegimeConformalIntervals({
      valRows: vaRows.map((r, i) => ({ bucket: r.bucket === 'night' ? 'night' : 'all_daylight', pred: vaHdPreds[i], y: r.y })),
      coverageTarget: 0.90, minValSamples: 30,
    });
    const confRegimeHd = fitRegimeConformalIntervals({
      valRows: vaRows.map((r, i) => ({ bucket: r.bucket, pred: vaHdPreds[i], y: r.y })),
      coverageTarget: 0.90, minValSamples: 30,
    });
    const confRegimeMoe = fitRegimeConformalIntervals({
      valRows: vaRows.map((r, i) => ({ bucket: r.bucket, pred: vaMoePreds[i], y: r.y })),
      coverageTarget: 0.90, minValSamples: 30,
    });

    const evalSplit = (rows, retroLabels) => {
      const actuals = rows.map((r) => r.y);
      const predsMap = {
        persistence_1h_ref: rows.map((r) => r.persist1h),
        seasonal_naive_24h: rows.map((r) => r.naive24),
        history_only_ridge_24h: rows.map((r) => clampSolar(histModel.predict(r.histFeat), r.tsMs)),
        raw_ghi_ridge_24h: rows.map((r) => clampSolar(rawRidge.predict(r.rawFeat), r.tsMs)),
        physics_ridge_iso_24h: rows.map((r) => clampSolar(isoRidge.predict(r.isoFeat), r.tsMs, acCeilingKw)),
        physics_ridge_hd_24h: rows.map((r) => clampSolar(hdRidge.predict(r.hdFeat), r.tsMs, acCeilingKw)),
        regime_moe_ridge_hd_24h: rows.map((r) => clampSolar(moeHd.predict({ bucket: r.bucket, feat: r.hdFeat }), r.tsMs, acCeilingKw)),
        regime_gated_hd_naive_24h: rows.map((r) => clampSolar(gateHdNaive.blend(r.bucket, clampSolar(hdRidge.predict(r.hdFeat), r.tsMs, acCeilingKw), r.naive24), r.tsMs, acCeilingKw)),
        regime_gated_hd_iso_24h: rows.map((r) => clampSolar(gateHdIso.blend(r.bucket, clampSolar(hdRidge.predict(r.hdFeat), r.tsMs, acCeilingKw), clampSolar(isoRidge.predict(r.isoFeat), r.tsMs, acCeilingKw)), r.tsMs, acCeilingKw)),
      };
      const baseRmse = computeForecastMetrics(actuals, predsMap.seasonal_naive_24h, SITE_CONFIG.dcCapacityKw, null).rmse;

      const summary = {};
      for (const [k, preds] of Object.entries(predsMap)) {
        const regErr = {};
        if (retroLabels) {
          for (let i = 0; i < rows.length; i += 1) {
            const rg = retroLabels[i].primaryRegime;
            if (!regErr[rg]) regErr[rg] = { a: [], p: [] };
            regErr[rg].a.push(actuals[i]);
            regErr[rg].p.push(preds[i]);
          }
        }
        summary[k] = {
          ...computeForecastMetrics(actuals, preds, SITE_CONFIG.dcCapacityKw, k === 'seasonal_naive_24h' ? null : baseRmse),
          exportLimit500Kw: eventStats(actuals, preds, 500),
          ...(retroLabels ? {
            byRetrospectiveRegime: Object.fromEntries(
              Object.entries(regErr).map(([rg, obj]) => {
                const em = computeForecastMetrics(obj.a, obj.p, SITE_CONFIG.dcCapacityKw, null);
                return [rg, { samples: obj.a.length, rmse: em.rmse, mae: em.mae, bias: em.bias }];
              })
            ),
          } : {}),
        };
      }
      return { summary, predsMap };
    };

    const valEval = evalSplit(vaRows, valRetro.slice(0, vaRows.length));
    const testEval = evalSplit(teRows, testRetro);

    modelsOut[m] = {
      derates: { isotropic: derateIso, hay_davies: derateHd },
      moeBucketStats: moeHd.bucketStats,
      gateHdNaiveStats: gateHdNaive.stats,
      gateHdIsoStats: gateHdIso.stats,
      conformalIntervalsOnTest: {
        globalHd: confGlobalHd.evaluate(teRows.map((r, i) => ({ bucket: r.bucket === 'night' ? 'night' : 'all_daylight', pred: testEval.predsMap.physics_ridge_hd_24h[i], y: r.y }))),
        regimeConditionalHd: confRegimeHd.evaluate(teRows.map((r, i) => ({ bucket: r.bucket, pred: testEval.predsMap.physics_ridge_hd_24h[i], y: r.y }))),
        regimeConditionalMoeHd: confRegimeMoe.evaluate(teRows.map((r, i) => ({ bucket: r.bucket, pred: testEval.predsMap.regime_moe_ridge_hd_24h[i], y: r.y }))),
      },
      validationLateSummer: valEval.summary,
      testAutumn: testEval.summary,
      testCausalBucketCounts: countBy(teRows, (r) => r.bucket),
    };

    modelPredsForDispatch[m] = {
      issuedMsArr: teRows.map((r) => r.issuedMs),
      predsMap: testEval.predsMap,
    };
  }

  const testActuals = testTimes.map((ms) => pvByMs.get(ms).powerKw);
  const testNaive = testTimes.map((ms) => pvByMs.get(ms - 24 * HOUR_MS)?.powerKw ?? 0);

  return {
    splits: {
      commonStartUtc: new Date(COMMON_START_MS).toISOString(),
      trainCutoffUtc: new Date(trainCutoffMs).toISOString(),
      trainHours: trainTimes.length,
      validationFromUtc: new Date(valTimes[0]).toISOString(),
      validationToUtc: new Date(valTimes[valTimes.length - 1]).toISOString(),
      validationHours: valTimes.length,
      testFromUtc: new Date(testTimes[0]).toISOString(),
      testToUtc: new Date(testTimes[testTimes.length - 1]).toISOString(),
      testHours: testTimes.length,
      acCeilingKwTrainCalibrated: acCeilingKw,
    },
    regimeDistributions: {
      validationRetrospectivePrimary: countBy(valRetro, (r) => r.primaryRegime),
      testRetrospectivePrimary: countBy(testRetro, (r) => r.primaryRegime),
      testErrorSensitiveHours: testRetro.filter((r) => r.flags.isErrorSensitive).length,
    },
    testRetro,
    testTimes,
    testActuals,
    testNaive,
    modelsOut,
    modelPredsForDispatch,
  };
}

// Exact `runRollingHorizonDispatch` replica returning full hourly telemetry + regret diagnostics
async function replayWithDiagnostics({ realizedSteps, forecastProvider, bess, reserveEnergyKwh = 0, horizonHours = 24 }) {
  const N = realizedSteps.length;
  const {
    capacityKwh, maxChargeKw, maxDischargeKw, minSocPct, maxSocPct, initialSocPct,
    roundTripEfficiencyPct, maxGridImportKw, maxGridExportKw,
    degradationCostPerKwh, curtailmentPenaltyPerKwh, demandChargePerKwMonth,
    terminalSocTargetPct, enforceNoSimultaneous,
  } = bess;
  const selfDischargePerHour = DEFAULT_PHYSICS_PARAMS.battery.selfDischargePerHour;
  const oneWayEff = Math.sqrt(clamp(roundTripEfficiencyPct, 50, 99.9) / 100);
  const demandMonthWeight = N / (24 * 30);
  const effectiveMaxExport = Number(maxGridExportKw);
  const effectiveMaxImport = Number(maxGridImportKw);

  let socPct = initialSocPct;
  let realizedPeakKw = 0;
  let exportRevenue = 0, importEnergyCost = 0, degradationCost = 0, curtailmentPenaltyCost = 0, totalCurtKwh = 0;
  let solverFailures = 0, exportViolations = 0, importViolations = 0;
  const hourlyNet = new Array(N);
  const battKw = new Array(N);
  const socArr = new Array(N);
  const peakEntrySocs = []; // SoC entering 16:00 PDT peak window

  for (let t = 0; t < N; t += 1) {
    const real = realizedSteps[t];
    if (localPdtHour(real.tsMs) === 16) peakEntrySocs.push(socPct);
    const fcSteps = forecastProvider(t, Math.min(horizonHours, N - t));
    const plan = await solveDispatchHorizon({
      steps: fcSteps, capacityKwh, maxChargeKw, maxDischargeKw, minSocPct, maxSocPct,
      initialSocPct: socPct, roundTripEfficiencyPct, selfDischargePerHour,
      maxGridImportKw, maxGridExportKw, exportTariffPerKwh: 0,
      degradationCostPerKwh, curtailmentPenaltyPerKwh, demandChargePerKwMonth,
      demandChargeWeight: demandMonthWeight, existingBillingPeakKw: realizedPeakKw,
      terminalSocTargetPct: terminalSocTargetPct ?? initialSocPct,
      terminalConstraintMode: 'soft', terminalPenaltyPerKwh: 500,
      enforceNoSimultaneous, reserveEnergyKwh,
    });
    let reqNet = 0;
    if (plan.feasible && plan.schedule.length > 0) reqNet = plan.schedule[0].chargeKw - plan.schedule[0].dischargeKw;
    else solverFailures += 1;

    let act = stepBatteryState({
      socPct, energyCapacityKwh: capacityKwh, ratedPowerKw: Math.max(maxChargeKw, maxDischargeKw),
      requestedNetKw: clamp(reqNet, -maxDischargeKw, maxChargeKw), dtHours: 1,
      minSocPct, maxSocPct, chargeEfficiency: oneWayEff, dischargeEfficiency: oneWayEff, selfDischargePerHour,
    });
    let netWithBatt = real.loadKw - real.genKw + act.actualPowerKw;
    if (netWithBatt > effectiveMaxImport + 1e-3) {
      const excess = netWithBatt - effectiveMaxImport;
      act = stepBatteryState({
        socPct, energyCapacityKwh: capacityKwh, ratedPowerKw: Math.max(maxChargeKw, maxDischargeKw),
        requestedNetKw: clamp(act.actualPowerKw - excess, -maxDischargeKw, maxChargeKw), dtHours: 1,
        minSocPct, maxSocPct, chargeEfficiency: oneWayEff, dischargeEfficiency: oneWayEff, selfDischargePerHour,
      });
      netWithBatt = real.loadKw - real.genKw + act.actualPowerKw;
    }
    socPct = act.nextSocPct;
    const imp = Math.max(0, netWithBatt);
    const surplus = Math.max(0, -netWithBatt);
    const exp = Math.min(surplus, effectiveMaxExport);
    const curt = Math.max(0, surplus - exp);
    if (exp > effectiveMaxExport + 1e-3) exportViolations += 1;
    if (imp > effectiveMaxImport + 1e-3) importViolations += 1;
    if (imp > realizedPeakKw) realizedPeakKw = imp;

    const hRev = exp * real.exportRate;
    const hImp = imp * real.importRate;
    const hDeg = act.energyThroughputKwh * degradationCostPerKwh;
    const hCurt = curt * curtailmentPenaltyPerKwh;
    exportRevenue += hRev; importEnergyCost += hImp; degradationCost += hDeg; curtailmentPenaltyCost += hCurt; totalCurtKwh += curt;
    hourlyNet[t] = hRev - hImp - hDeg - hCurt;
    battKw[t] = act.actualPowerKw;
    socArr[t] = socPct;
  }

  const netVal = exportRevenue - importEnergyCost - degradationCost - curtailmentPenaltyCost;
  const meanSoc = socArr.reduce((s, x) => s + x, 0) / N;
  const socStd = Math.sqrt(socArr.reduce((s, x) => s + (x - meanSoc) ** 2, 0) / N);
  return {
    netValueUsd: round2(netVal),
    unroundedNetValueUsd: netVal,
    exportRevenueUsd: round2(exportRevenue),
    degradationCostUsd: round2(degradationCost),
    curtailmentPenaltyUsd: round2(curtailmentPenaltyCost),
    curtailmentKwh: round2(totalCurtKwh),
    endSocPct: round2(socPct),
    solverFailures,
    exportViolations,
    importViolations,
    socSummary: {
      meanPct: round2(meanSoc),
      stdPct: round2(socStd),
      minPct: round2(Math.min(...socArr)),
      maxPct: round2(Math.max(...socArr)),
      pctHoursAtFloor: round2((socArr.filter((s) => s <= minSocPct + 0.1).length / N) * 100),
      pctHoursAtCeiling: round2((socArr.filter((s) => s >= maxSocPct - 0.1).length / N) * 100),
      meanPeakEntrySoc1600Pct: round2(peakEntrySocs.reduce((s, x) => s + x, 0) / peakEntrySocs.length),
    },
    hourlyNet,
    battKw,
  };
}

function getDispatchStrategies() {
  return [
    { id: 'seasonal_naive_24h', label: 'Seasonal-Naive 24h', model: null, key: 'naive' },
    { id: 'raw_ghi_ridge_ecmwf', label: 'Raw-GHI Ridge (ECMWF)', model: 'ecmwf_ifs025', key: 'raw_ghi_ridge_24h' },
    { id: 'physics_ridge_iso_ecmwf', label: 'Physics Ridge Isotropic (ECMWF)', model: 'ecmwf_ifs025', key: 'physics_ridge_iso_24h' },
    { id: 'physics_ridge_hd_ecmwf', label: 'Physics Ridge Hay-Davies (ECMWF)', model: 'ecmwf_ifs025', key: 'physics_ridge_hd_24h' },
    { id: 'physics_ridge_hd_reserve100_ecmwf', label: 'Physics Ridge HD + 100 kWh Reserve (ECMWF)', model: 'ecmwf_ifs025', key: 'physics_ridge_hd_24h', reserveEnergyKwh: 100 },
    { id: 'regime_moe_ridge_hd_ecmwf', label: 'Regime MoE Ridge HD (ECMWF)', model: 'ecmwf_ifs025', key: 'regime_moe_ridge_hd_24h' },
    { id: 'regime_gated_hd_naive_ecmwf', label: 'Regime-Gated HD/Naive (ECMWF)', model: 'ecmwf_ifs025', key: 'regime_gated_hd_naive_24h' },
    { id: 'physics_ridge_hd_icon', label: 'Physics Ridge Hay-Davies (ICON)', model: 'icon_seamless', key: 'physics_ridge_hd_24h' },
    { id: 'regime_moe_ridge_hd_icon', label: 'Regime MoE Ridge HD (ICON)', model: 'icon_seamless', key: 'regime_moe_ridge_hd_24h' },
    { id: 'regime_gated_hd_naive_icon', label: 'Regime-Gated HD/Naive (ICON)', model: 'icon_seamless', key: 'regime_gated_hd_naive_24h' },
  ];
}

async function runDispatchCase(caseId) {
  const c = DISPATCH_CASES.find((x) => x.id === caseId);
  assert.ok(c);
  const ctx = buildStage2DContext();
  const realizedSteps = ctx.testTimes.map((tsMs, i) => {
    const tsIso = new Date(tsMs).toISOString();
    const exp = getCaExportTariffUsd(tsIso);
    return { ts: tsIso, tsMs, genKw: ctx.testActuals[i], loadKw: 0, importRate: round4(exp + 0.03), exportRate: exp };
  });

  // Oracle diagnostic (single global MILP solve)
  const oraclePlan = await solveDispatchHorizon({ steps: realizedSteps, ...c.bess, demandChargeWeight: 0 });
  const oracleHourlyNet = oraclePlan.schedule.map((s) => s.gridExportKw * s.exportRate - s.gridImportKw * s.importRate - (s.chargeKw + s.dischargeKw) * c.bess.degradationCostPerKwh - s.curtailmentKw * c.bess.curtailmentPenaltyPerKwh);
  const oracleBattKw = oraclePlan.schedule.map((s) => s.chargeKw - s.dischargeKw);
  const oracleNet = -oraclePlan.costs.totalOperatingCost;

  let baseCurtKwh = 0;
  for (const s of realizedSteps) baseCurtKwh += Math.max(0, s.genKw - c.bess.maxGridExportKw);

  const strats = getDispatchStrategies();
  const out = {};
  const hourlyMap = {};
  let causalChecks = 0;

  for (const st of strats) {
    const preds = st.model ? ctx.modelPredsForDispatch[st.model].predsMap[st.key] : ctx.testNaive;
    const issued = st.model ? ctx.modelPredsForDispatch[st.model].issuedMsArr : null;
    const provider = (t, h) => {
      const originMs = realizedSteps[t].tsMs;
      const arr = [];
      for (let k = 0; k < h; k += 1) {
        const sr = realizedSteps[t + k];
        assert.equal(sr.tsMs, originMs + k * HOUR_MS);
        if (issued) assert.ok(issued[t + k] <= originMs);
        causalChecks += 1;
        arr.push({ ts: sr.ts, genKw: preds[t + k], loadKw: 0, importRate: sr.importRate, exportRate: sr.exportRate });
      }
      return arr;
    };

    const rep = await replayWithDiagnostics({ realizedSteps, forecastProvider: provider, bess: c.bess, reserveEnergyKwh: st.reserveEnergyKwh || 0 });
    hourlyMap[st.id] = rep.hourlyNet;

    // Decision sign-flips vs oracle + regime-stratified dispatch regret
    let signFlips = 0;
    const regretByRegime = {};
    for (let t = 0; t < realizedSteps.length; t += 1) {
      if ((rep.battKw[t] > 1 && oracleBattKw[t] < -1) || (rep.battKw[t] < -1 && oracleBattKw[t] > 1)) signFlips += 1;
      const rg = ctx.testRetro[t].primaryRegime;
      regretByRegime[rg] = (regretByRegime[rg] || 0) + (oracleHourlyNet[t] - rep.hourlyNet[t]);
    }

    out[st.id] = {
      strategyId: st.id,
      label: st.label,
      reserveEnergyKwh: st.reserveEnergyKwh || 0,
      netValueUsd: rep.netValueUsd,
      regretVsOracleUsd: round2(oracleNet - rep.unroundedNetValueUsd),
      curtailmentKwh: rep.curtailmentKwh,
      curtailmentAvoidedKwh: round2(baseCurtKwh - rep.curtailmentKwh),
      exportRevenueUsd: rep.exportRevenueUsd,
      degradationCostUsd: rep.degradationCostUsd,
      curtailmentPenaltyUsd: rep.curtailmentPenaltyUsd,
      endSocPct: rep.endSocPct,
      exportViolations: rep.exportViolations,
      importViolations: rep.importViolations,
      solverFailures: rep.solverFailures,
      decisionSignFlipsVsOracle: signFlips,
      socSummary: rep.socSummary,
      regretByRetrospectiveRegimeUsd: Object.fromEntries(Object.entries(regretByRegime).map(([k, v]) => [k, round2(v)])),
    };
  }

  // Paired daily stats vs seasonal_naive_24h (unrounded $0.01/day deadband + Holm-Bonferroni)
  const naiveH = hourlyMap.seasonal_naive_24h;
  const naiveNet = out.seasonal_naive_24h.netValueUsd;
  const rawStats = [];
  for (const st of strats) {
    if (st.id === 'seasonal_naive_24h') continue;
    const candH = hourlyMap[st.id];
    const daily = [];
    for (let d = 0; d < 48; d += 1) {
      let s = 0;
      for (let h = 0; h < 24; h += 1) s += candH[d * 24 + h] - naiveH[d * 24 + h];
      daily.push(s);
    }
    const wx = wilcoxonSignedRank(daily, { zeroTolerance: 0.01 });
    const sg = signTest(daily, { zeroTolerance: 0.01 });
    out[st.id].deltaVsNaiveUsd = round2(out[st.id].netValueUsd - naiveNet);
    rawStats.push({
      strategyId: st.id,
      totalDeltaUsd: out[st.id].deltaVsNaiveUsd,
      lag1Autocorrelation: lag1Autocorrelation(daily),
      wx,
      sg,
      bootL3Circ: movingBlockBootstrap(daily, { blockSize: 3, circular: true, resamples: 10000, seed: 20261227 }),
      bootL5Circ: movingBlockBootstrap(daily, { blockSize: 5, circular: true, resamples: 10000, seed: 20261227 }),
      bootL7Circ: movingBlockBootstrap(daily, { blockSize: 7, circular: true, resamples: 10000, seed: 20261227 }),
    });
  }

  const wxHolm = holmBonferroni(rawStats.map((x) => ({ strategyId: x.strategyId, rawP: x.wx.pValueTwoSided })), 0.05);
  const sgHolm = holmBonferroni(rawStats.map((x) => ({ strategyId: x.strategyId, rawP: x.sg.pValueTwoSided })), 0.05);
  const statsVsNaive = Object.fromEntries(rawStats.map((x, i) => [x.strategyId, {
    ...x,
    wilcoxonHolmAdjustedP: wxHolm[i].adjustedP,
    wilcoxonRejectHolm05: wxHolm[i].rejectAtAlpha05,
    signHolmAdjustedP: sgHolm[i].adjustedP,
    signRejectHolm05: sgHolm[i].rejectAtAlpha05,
  }]));

  return {
    caseId: c.id,
    label: c.label,
    bess: c.bess,
    causalChecks,
    oracleNetValueUsd: round2(oracleNet),
    strategies: out,
    statsVsNaive,
  };
}

// =========================================================================
// Worker or parallel orchestrator
// =========================================================================
const wIdx = process.argv.indexOf('--worker-case');
if (wIdx >= 0) {
  const caseId = process.argv[wIdx + 1];
  const outFile = process.argv[process.argv.indexOf('--out') + 1];
  fs.writeFileSync(outFile, JSON.stringify(await runDispatchCase(caseId)));
  process.exit(0);
}

console.log('Running Stage 2D Workstreams A & B (regimes + forecasting across 3 NWP models)...');
const ctx = buildStage2DContext();
console.log('Workstreams A & B done. Running Workstream C (4 dispatch cases in parallel)...');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridlens-stage2d-'));
const t0 = performance.now();
const dispatchByCase = {};
await Promise.all(DISPATCH_CASES.map(async (c) => {
  const outFile = path.join(tmpDir, `${c.id}.json`);
  const ts = performance.now();
  await new Promise((resolve, reject) => {
    const ch = spawn(process.execPath, [process.argv[1], '--worker-case', c.id, '--out', outFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    ch.stderr.on('data', (d) => { err += d.toString(); });
    ch.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Worker ${c.id} exit ${code}: ${err}`))));
  });
  dispatchByCase[c.id] = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  console.log(`  done: ${c.id} (${((performance.now() - ts) / 1000).toFixed(1)}s, checks=${dispatchByCase[c.id].causalChecks})`);
}));
fs.rmSync(tmpDir, { recursive: true, force: true });

// Global Holm-Bonferroni across all 4 cases x 9 non-naive strategies = 36 tests
const globalWxItems = [];
const globalSgItems = [];
for (const c of DISPATCH_CASES) {
  for (const [sid, st] of Object.entries(dispatchByCase[c.id].statsVsNaive)) {
    globalWxItems.push({ caseId: c.id, strategyId: sid, deltaUsd: st.totalDeltaUsd, rawP: st.wx.pValueTwoSided });
    globalSgItems.push({ caseId: c.id, strategyId: sid, deltaUsd: st.totalDeltaUsd, rawP: st.sg.pValueTwoSided });
  }
}

const output = {
  schemaVersion: '1.0.0',
  phase: '6D-Stage2D',
  generatedAt: new Date().toISOString(),
  elapsedDispatchSeconds: round2((performance.now() - t0) / 1000),
  projectIdentity: 'Integration of AI and IoT for Smart Renewable Energy Management',
  regimeThresholds: DEFAULT_REGIME_THRESHOLDS,
  splits: ctx.splits,
  regimeDistributions: ctx.regimeDistributions,
  forecastingByNwpModel: ctx.modelsOut,
  dispatchIntelligence: {
    cases: dispatchByCase,
    globalHolm36: {
      wilcoxonSurvivors: holmBonferroni(globalWxItems, 0.05).filter((x) => x.rejectAtAlpha05),
      signSurvivors: holmBonferroni(globalSgItems, 0.05).filter((x) => x.rejectAtAlpha05),
    },
  },
};

const outPath = path.resolve('data/benchmarks/phase6d_stage2d_regime_results.json');
fs.writeFileSync(outPath, JSON.stringify(output, null, 2));

console.log(`\n=== STAGE 2D COMPLETE (${output.elapsedDispatchSeconds}s) -> ${outPath} ===`);
console.log('Test retrospective regimes:', JSON.stringify(ctx.regimeDistributions.testRetrospectivePrimary));
console.log('\n--- Workstream B: Autumn Test (n=1,154) Summary ---');
for (const m of MODELS) {
  console.log(`\n[${m}] gateHdNaive=${JSON.stringify(Object.fromEntries(Object.entries(ctx.modelsOut[m].gateHdNaiveStats).map(([k, v]) => [k, v.weightCandidate])))}`);
  for (const [k, v] of Object.entries(ctx.modelsOut[m].testAutumn)) {
    console.log(`  ${k.padEnd(28)} rmse=${String(v.rmse).padStart(6)} mae=${String(v.mae).padStart(5)} bias=${String(v.bias).padStart(6)} >500F1=${String(v.exportLimit500Kw.f1).padStart(6)} R=${String(v.exportLimit500Kw.recall).padStart(6)}`);
  }
  const ci = ctx.modelsOut[m].conformalIntervalsOnTest;
  console.log(`  conformal90 PICP/W: global=${ci.globalHd.picp}/${ci.globalHd.meanWidthKw}kW | regimeHd=${ci.regimeConditionalHd.picp}/${ci.regimeConditionalHd.meanWidthKw}kW | regimeMoe=${ci.regimeConditionalMoeHd.picp}/${ci.regimeConditionalMoeHd.meanWidthKw}kW`);
}

console.log('\n--- Workstream C: Dispatch Regret & Pre-Peak SoC Diagnosis ---');
for (const c of DISPATCH_CASES) {
  const dc = dispatchByCase[c.id];
  console.log(`\n[${c.id}] oracle=$${dc.oracleNetValueUsd}`);
  for (const [sid, r] of Object.entries(dc.strategies)) {
    const st = dc.statsVsNaive[sid];
    const statTxt = st ? `dN=$${st.totalDeltaUsd >= 0 ? '+' : ''}${st.totalDeltaUsd} wx_p=${st.wx.pValueTwoSided} wxAdj=${st.wilcoxonHolmAdjustedP} L7=[${st.bootL7Circ.ci95LowUsd},${st.bootL7Circ.ci95HighUsd}] ac1=${st.lag1Autocorrelation}` : 'REF';
    console.log(`  ${sid.padEnd(34)} net=$${String(r.netValueUsd).padStart(8)} regret=$${String(r.regretVsOracleUsd).padStart(6)} flips=${String(r.decisionSignFlipsVsOracle).padStart(3)} soc16=${r.socSummary.meanPeakEntrySoc1600Pct}% expV=${r.exportViolations} | ${statTxt}`);
  }
}
console.log('\nGlobal Holm-36 WX survivors:', JSON.stringify(output.dispatchIntelligence.globalHolm36.wilcoxonSurvivors));
console.log('Global Holm-36 SG survivors:', JSON.stringify(output.dispatchIntelligence.globalHolm36.signSurvivors));
