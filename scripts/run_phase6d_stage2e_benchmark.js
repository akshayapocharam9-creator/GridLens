/**
 * Phase 6D Stage 2E — Cross-Site Generalization, Distribution Shift,
 * Adaptive Forecast Reliability & Dispatch Robustness Benchmark.
 *
 * Strictly preserves ALL Phase 5–6D Stage 2D artifacts, `solarPhysics.js`,
 * `forecasting.js`, `lpOptimizer.js`, and live Track B.
 *
 * Sites:
 *  - Site 1: NREL PVDAQ 2107 (Arbuckle, CA, 893 kW DC, fixed-tilt 25° S, Csa climate)
 *  - Site 2: NREL PVDAQ 9068 (Kersey, CO, 4,738 kW DC, single-axis tracker, Bsk climate, 2024-01 -> 2025-04)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { clamp, DEFAULT_PHYSICS_PARAMS, stepBatteryState } from '../backend/src/services/physics.js';
import { computeForecastMetrics, fitRidgeRegression } from '../backend/src/services/forecasting.js';
import { computeSolarElevationDeg } from '../backend/src/services/benchmarkForecast.js';
import { computeSolarPosition, convertNwpToPvAcKw, transposeToPoa } from '../backend/src/services/solarPhysics.js';
import { classifyCausalForecastRegime } from '../backend/src/services/solarRegimes.js';
import { fitRegimeMoERidge, fitValidationRegimeGate } from '../backend/src/services/regimeForecasting.js';
import {
  computeCausalResidualDrift,
  computeIssuanceInputShift,
  computeRetrospectiveShiftSummary,
} from '../backend/src/services/driftMonitor.js';
import {
  runAdaptiveConformalInference,
  runRollingConformal,
  runStaticConformal,
} from '../backend/src/services/adaptiveCalibration.js';
import { solveDispatchHorizon } from '../backend/src/services/lpOptimizer.js';
import {
  holmBonferroni,
  lag1Autocorrelation,
  movingBlockBootstrap,
  signTest,
  wilcoxonSignedRank,
} from './lib/stage2c_r1_stats_lib.js';

const HOUR_MS = 3_600_000;
const MODELS_2107 = ['gfs_seamless', 'icon_seamless', 'ecmwf_ifs025'];
const SITE_2107 = { id: 'pvdaq_2107', lat: 38.996306, lon: -122.134111, dcKw: 893.0, acKw: 704.8, tiltDeg: 25, azDeg: 180, exportCapKw: 500, utcOffsetH: -7 };
const SITE_9068 = { id: 'pvdaq_9068', lat: 40.3864, lon: -104.5512, dcKw: 4738.0, acKw: 3820.0, exportCapKw: 2500, utcOffsetH: -7 };

const round2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
const round4 = (x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null);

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

function seasonOfMs(tsMs) {
  const m = new Date(tsMs).getUTCMonth() + 1;
  if ([12, 1, 2].includes(m)) return 'winter';
  if ([3, 4, 5].includes(m)) return 'spring';
  if ([6, 7, 8].includes(m)) return 'summer';
  return 'autumn';
}

// =========================================================================
// Load Site 1 (PVDAQ 2107) and Site 2 (PVDAQ 9068)
// =========================================================================
function loadSite2107() {
  const pv = new Map();
  for (const r of loadCsv('data/benchmarks/pvdaq_2107_2024_hourly.csv')) {
    const ms = Date.parse(r.ts);
    pv.set(ms, { ts: r.ts, ms, powerKw: toNum(r.power_kw), isComplete: r.is_complete_hour === '1', poaWm2: r.has_irradiance === '1' ? toNum(r.poa_irradiance_wm2) : NaN, tempC: toNum(r.ambient_temp_c) });
  }
  const nwp = Object.fromEntries(MODELS_2107.map((m) => [m, new Map()]));
  for (const r of loadCsv('data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv')) {
    if (!nwp[r.model]) continue;
    nwp[r.model].set(Date.parse(r.valid_at), {
      issuedMs: Date.parse(r.issued_at), ghiMean: toNum(r.ghi_wm2), ghiInst: toNum(r.ghi_instant_wm2),
      tempC: toNum(r.ambient_temp_c), cloudPct: toNum(r.cloud_cover_pct), windMs: toNum(r.wind_speed_10m_ms),
    });
  }
  for (const r of loadCsv('data/benchmarks/pvdaq_2107_2024_nwp_phase6d_instant.csv')) {
    const cur = nwp[r.model]?.get(Date.parse(r.valid_at));
    if (cur) { cur.dniInst = toNum(r.dni_instant_wm2); cur.dhiInst = toNum(r.dhi_instant_wm2); }
  }
  return { pv, nwp };
}

function loadSite9068() {
  const pv = new Map();
  for (const r of loadCsv('data/benchmarks/pvdaq_9068_2024_2025_hourly.csv')) {
    const ms = Date.parse(r.ts);
    pv.set(ms, { ts: r.ts, ms, powerKw: toNum(r.power_kw), isComplete: r.is_complete_hour === '1', poaWm2: r.has_irradiance === '1' ? toNum(r.poa_irradiance_wm2) : NaN });
  }
  const nwp = new Map();
  for (const r of loadCsv('data/benchmarks/pvdaq_9068_2024_2025_nwp_gfs.csv')) {
    nwp.set(Date.parse(r.valid_at), {
      issuedMs: Date.parse(r.issued_at), ghiMean: toNum(r.ghi_wm2), ghiInst: toNum(r.ghi_instant_wm2),
      dniInst: toNum(r.dni_instant_wm2), dhiInst: toNum(r.dhi_instant_wm2),
      tempC: toNum(r.ambient_temp_c), cloudPct: toNum(r.cloud_cover_pct), windMs: toNum(r.wind_speed_10m_ms),
    });
  }
  return { pv, nwp };
}

// Dimensionless capacity-factor feature builder (shared identically across 2107 <-> 9068 transfer!)
function buildTransferRow(site, pvMap, nwpMap, tsMs) {
  const t = pvMap.get(tsMs);
  const o = pvMap.get(tsMs - 24 * HOUR_MS);
  const b168 = pvMap.get(tsMs - 168 * HOUR_MS);
  const ma24 = meanWindow(pvMap, tsMs - 24 * HOUR_MS, 24, 20);
  const n = nwpMap.get(tsMs);
  if (!t?.isComplete || !o?.isComplete || !b168?.isComplete || ma24 === null || !n) return null;
  if (!Number.isFinite(n.ghiInst) || !Number.isFinite(n.dniInst) || !Number.isFinite(n.dhiInst) || !Number.isFinite(n.tempC) || !Number.isFinite(n.cloudPct) || !Number.isFinite(n.windMs)) return null;
  assert.ok(n.issuedMs <= tsMs - 24 * HOUR_MS);
  const sp = computeSolarPosition(tsMs, site.lat, site.lon);
  const cf = clamp(Math.max(0, t.powerKw) / site.dcKw, 0, 1.05);
  const lag24Cf = clamp(Math.max(0, o.powerKw) / site.dcKw, 0, 1.05);
  const lag168Cf = clamp(Math.max(0, b168.powerKw) / site.dcKw, 0, 1.05);
  const ma24Cf = clamp(ma24 / site.dcKw, 0, 1.05);
  const localHr = (new Date(tsMs).getUTCHours() + site.utcOffsetH + 24) % 24;
  const reg = classifyCausalForecastRegime({
    forecastGhiWm2: n.ghiInst, forecastPoaWm2: n.ghiInst, forecastCloudCoverPct: n.cloudPct,
    forecastBaseAcKw: cf > 0 ? lag24Cf * site.dcKw : 0, solarPos: sp,
    ratedDcKw: site.dcKw, exportCapKw: site.exportCapKw, localHour: localHr,
  });
  return {
    tsMs, season: seasonOfMs(tsMs), elevDeg: sp.elevationDeg,
    bucket: reg.routingBucket,
    yKw: Math.max(0, t.powerKw),
    yCf: cf,
    naive24Kw: Math.max(0, o.powerKw),
    naive24Cf: lag24Cf,
    ghiInst: n.ghiInst,
    tempC: n.tempC,
    poaWm2: t.poaWm2,
    featCf: [
      n.ghiInst / 1000, n.dniInst / 1000, n.dhiInst / 1000,
      n.tempC / 40, n.cloudPct / 100, n.windMs / 10,
      (n.ghiInst / 1000) * (n.tempC / 40),
      Math.max(0, Math.sin(sp.elevationDeg * Math.PI / 180)),
      lag24Cf, lag168Cf, ma24Cf, ...calFeat(tsMs),
    ],
    featHistCf: [lag24Cf, lag168Cf, ma24Cf, ...calFeat(tsMs)],
  };
}

function clampKw(raw, elevDeg, ceilKw) {
  return elevDeg < -2.0 ? 0 : clamp(raw, 0, ceilKw);
}

// =========================================================================
// Run adaptive calibration suite on a validated (valStream, testStream) pair
// =========================================================================
function evalCalibrationSuite(valStream, testStream, maxBound) {
  const valDayErrs = valStream.filter((r) => r.bucket !== 'night').map((r) => Math.abs(r.y - r.pred));
  const staticRes = runStaticConformal({ valDaylightAbsErrs: valDayErrs, testStream, coverageTarget: 0.90, maxBound });
  const r168 = runRollingConformal({ historyStream: valStream, testStream, windowHours: 168, revealLagSteps: 24, coverageTarget: 0.90, maxBound });
  const r336 = runRollingConformal({ historyStream: valStream, testStream, windowHours: 336, revealLagSteps: 24, coverageTarget: 0.90, maxBound });
  const r720 = runRollingConformal({ historyStream: valStream, testStream, windowHours: 720, revealLagSteps: 24, coverageTarget: 0.90, maxBound });
  const reg336 = runRollingConformal({ historyStream: valStream, testStream, windowHours: 336, revealLagSteps: 24, regimeConditional: true, minRegimeSamples: 30, coverageTarget: 0.90, maxBound });
  const aci02 = runAdaptiveConformalInference({ historyStream: valStream, testStream, windowHours: 336, revealLagSteps: 24, gamma: 0.02, coverageTarget: 0.90, maxBound });
  const aci05 = runAdaptiveConformalInference({ historyStream: valStream, testStream, windowHours: 336, revealLagSteps: 24, gamma: 0.05, coverageTarget: 0.90, maxBound });
  return {
    static_split_conformal: staticRes,
    rolling_global_168h: r168,
    rolling_global_336h: r336,
    rolling_global_720h: r720,
    rolling_regime_336h: reg336,
    aci_336h_g0_02: aci02,
    aci_336h_g0_05: aci05,
  };
}

// =========================================================================
// Main Analysis: Workstreams B, C, D
// =========================================================================
function runAnalytics() {
  const s2107 = loadSite2107();
  const s9068 = loadSite9068();

  // Site 1 (PVDAQ 2107) — exact Stage 2B/2D timeline
  const pre2107 = [...s2107.pv.keys()].filter((ms) => ms >= Date.parse('2024-03-07T00:00:00Z') && ms < Date.parse('2024-09-15T05:00:00Z')).sort((a, b) => a - b);
  const trCut2107 = pre2107[Math.floor(pre2107.length * 0.75)];
  const tr2107 = pre2107.filter((ms) => ms <= trCut2107);
  const va2107 = pre2107.filter((ms) => ms > trCut2107 + 24 * HOUR_MS);
  const te2107 = [];
  for (let ms = Date.parse('2024-09-15T05:00:00Z'); ms <= Date.parse('2024-11-02T06:00:00Z'); ms += HOUR_MS) te2107.push(ms);

  // Site 2 (PVDAQ 9068) — 16 months! Train Jan-Jul 2024, Val Aug-Sep 14 2024, Test Sep 15 2024 -> Apr 30 2025
  const all9068 = [...s9068.pv.keys()].sort((a, b) => a - b);
  const tr9068 = all9068.filter((ms) => ms >= Date.parse('2024-01-19T12:00:00Z') && ms <= Date.parse('2024-07-31T23:00:00Z'));
  const va9068 = all9068.filter((ms) => ms >= Date.parse('2024-08-02T00:00:00Z') && ms < Date.parse('2024-09-15T00:00:00Z'));
  const te9068 = all9068.filter((ms) => ms >= Date.parse('2024-09-15T00:00:00Z'));

  // Build Site 1 GFS physics HD predictions for Workstream B/C across all 3 NWP models
  const calibration2107ByModel = {};
  const drift2107ByModel = {};
  for (const m of MODELS_2107) {
    const nMap = s2107.nwp[m];
    // Fit HD derate strictly on tr2107
    let num = 0, den = 0;
    for (const ms of tr2107) {
      const pv = s2107.pv.get(ms), n = nMap.get(ms);
      if (!pv?.isComplete || !n || !Number.isFinite(n.ghiInst) || !Number.isFinite(n.dniInst) || !Number.isFinite(n.dhiInst)) continue;
      const sp = computeSolarPosition(ms, SITE_2107.lat, SITE_2107.lon);
      const poa = transposeToPoa({ ghiWm2: n.ghiInst, dniWm2: n.dniInst, dhiWm2: n.dhiInst, solarPos: sp, tiltDeg: 25, surfaceAzimuthDeg: 180, albedo: 0.2, model: 'hay_davies', dayOfYear: sp.dayOfYear });
      if (!poa.isValid || poa.isNight) continue;
      const conv = convertNwpToPvAcKw({ poaWm2: poa.poaTotalWm2, ambientTempC: n.tempC, windSpeedMs: n.windMs, dcCapacityKw: SITE_2107.dcKw, acCeilingKw: SITE_2107.dcKw * 2, systemDerate: 1.0, tempModel: 'faiman' });
      if (conv.acPreClipKw < 20 || pv.powerKw >= SITE_2107.acKw * 0.95) continue;
      num += conv.acPreClipKw * pv.powerKw; den += conv.acPreClipKw * conv.acPreClipKw;
    }
    const derate = round4(clamp(num / den, 0.5, 1.25));
    const mk = (ms) => {
      const pv = s2107.pv.get(ms), o = s2107.pv.get(ms - 24 * HOUR_MS), b = s2107.pv.get(ms - 168 * HOUR_MS), ma = meanWindow(s2107.pv, ms - 24 * HOUR_MS, 24, 20), n = nMap.get(ms);
      if (!pv?.isComplete || !o?.isComplete || !b?.isComplete || ma === null || !n || !Number.isFinite(n.ghiInst) || !Number.isFinite(n.dniInst) || !Number.isFinite(n.dhiInst) || !Number.isFinite(n.tempC) || !Number.isFinite(n.cloudPct) || !Number.isFinite(n.windMs)) return null;
      const sp = computeSolarPosition(ms, SITE_2107.lat, SITE_2107.lon);
      const poa = transposeToPoa({ ghiWm2: n.ghiInst, dniWm2: n.dniInst, dhiWm2: n.dhiInst, solarPos: sp, tiltDeg: 25, surfaceAzimuthDeg: 180, albedo: 0.2, model: 'hay_davies', dayOfYear: sp.dayOfYear });
      const conv = convertNwpToPvAcKw({ poaWm2: poa.poaTotalWm2, ambientTempC: n.tempC, windSpeedMs: n.windMs, dcCapacityKw: SITE_2107.dcKw, acCeilingKw: SITE_2107.acKw, systemDerate: derate, tempModel: 'faiman' });
      const reg = classifyCausalForecastRegime({ forecastGhiWm2: n.ghiInst, forecastPoaWm2: poa.poaTotalWm2, forecastCloudCoverPct: n.cloudPct, forecastBaseAcKw: conv.acPowerKw, solarPos: sp, ratedDcKw: SITE_2107.dcKw, exportCapKw: SITE_2107.exportCapKw, localHour: (new Date(ms).getUTCHours() - 7 + 24) % 24 });
      return { tsMs: ms, bucket: reg.routingBucket, elevDeg: sp.elevationDeg, y: pv.powerKw, ghiInst: n.ghiInst, tempC: n.tempC, poaWm2: pv.poaWm2, feat: [conv.acPowerKw, poa.poaTotalWm2, conv.cellTempC, poa.poaTotalWm2 * conv.cellTempC * 0.01, n.cloudPct, n.windMs, o.powerKw, b.powerKw, ma, ...calFeat(ms)] };
    };
    const trR = tr2107.map(mk).filter(Boolean), vaR = va2107.map(mk).filter(Boolean), teR = te2107.map(mk).filter(Boolean);
    const mdl = fitRidgeRegression(trR.map((r) => r.feat), trR.map((r) => r.y), 1.5);
    const toStream = (rows) => rows.map((r) => ({ tsMs: r.tsMs, bucket: r.bucket, pred: clampKw(mdl.predict(r.feat), r.elevDeg, SITE_2107.acKw), y: r.y, ghiInst: r.ghiInst, tempC: r.tempC, poaWm2: r.poaWm2 }));
    const valS = toStream(vaR), testS = toStream(teR);
    calibration2107ByModel[m] = evalCalibrationSuite(valS, testS, SITE_2107.dcKw * 1.1);

    const cnt = (rows) => rows.reduce((a, r) => { a[r.bucket] = (a[r.bucket] || 0) + 1; return a; }, {});
    drift2107ByModel[m] = {
      issuanceShift_trainToTest: computeIssuanceInputShift({
        refSeries: { irradiance: trR.map((r) => r.ghiInst), tempC: trR.map((r) => r.tempC), regimeCounts: cnt(trR) },
        curSeries: { irradiance: teR.map((r) => r.ghiInst), tempC: teR.map((r) => r.tempC), regimeCounts: cnt(teR) },
      }),
      causalResidualDrift_valToTest: computeCausalResidualDrift({
        baselineResiduals: valS.map((r) => ({ err: r.pred - r.y, tempC: r.tempC, poaWm2: r.poaWm2, powerKw: r.y })),
        recentResiduals: testS.map((r) => ({ err: r.pred - r.y, tempC: r.tempC, poaWm2: r.poaWm2, powerKw: r.y })),
      }),
      retrospectiveShift_valToTest: computeRetrospectiveShiftSummary({
        refLabel: 'val_late_summer_2024', curLabel: 'test_autumn_2024',
        refRows: valS.map((r) => ({ irradianceWm2: r.ghiInst, tempC: r.tempC, err: r.pred - r.y, regime: r.bucket })),
        curRows: testS.map((r) => ({ irradianceWm2: r.ghiInst, tempC: r.tempC, err: r.pred - r.y, regime: r.bucket })),
      }),
    };
  }

  // Build standardized capacity-factor transfer sets for BOTH sites (GFS seamless)
  const tr2107Cf = tr2107.map((ms) => buildTransferRow(SITE_2107, s2107.pv, s2107.nwp.gfs_seamless, ms)).filter(Boolean);
  const va2107Cf = va2107.map((ms) => buildTransferRow(SITE_2107, s2107.pv, s2107.nwp.gfs_seamless, ms)).filter(Boolean);
  const te2107Cf = te2107.map((ms) => buildTransferRow(SITE_2107, s2107.pv, s2107.nwp.gfs_seamless, ms)).filter(Boolean);

  const tr9068Cf = tr9068.map((ms) => buildTransferRow(SITE_9068, s9068.pv, s9068.nwp, ms)).filter(Boolean);
  const va9068Cf = va9068.map((ms) => buildTransferRow(SITE_9068, s9068.pv, s9068.nwp, ms)).filter(Boolean);
  const te9068Cf = te9068.map((ms) => buildTransferRow(SITE_9068, s9068.pv, s9068.nwp, ms)).filter(Boolean);

  // Train dimensionless CF models strictly on each site's training set
  const m2107Within = fitRidgeRegression(tr2107Cf.map((r) => r.featCf), tr2107Cf.map((r) => r.yCf), 1.5);
  const m2107Hist = fitRidgeRegression(tr2107Cf.map((r) => r.featHistCf), tr2107Cf.map((r) => r.yCf), 1.5);
  const m9068Within = fitRidgeRegression(tr9068Cf.map((r) => r.featCf), tr9068Cf.map((r) => r.yCf), 1.5);
  const m9068Hist = fitRidgeRegression(tr9068Cf.map((r) => r.featHistCf), tr9068Cf.map((r) => r.yCf), 1.5);
  const m9068Moe = fitRegimeMoERidge({ trainRows: tr9068Cf.map((r) => ({ bucket: r.bucket, feat: r.featCf, y: r.yCf })), lambda: 1.5, minRegimeSamples: 60 });

  // Validation-only regime gate for Site 2 (9068)
  const gate9068 = fitValidationRegimeGate({
    valRows: va9068Cf.map((r) => ({ bucket: r.bucket, candidatePred: clampKw(m9068Within.predict(r.featCf), r.elevDeg, 1.05), fallbackPred: r.naive24Cf, y: r.yCf })),
    minValSamples: 25,
  });

  const scoreCfModel = (rows, site, predCfFn, baseRmseKw) => {
    const aKw = rows.map((r) => r.yKw);
    const pKw = rows.map((r) => clampKw(predCfFn(r), r.elevDeg, 1.05) * site.dcKw);
    const overall = computeForecastMetrics(aKw, pKw, site.dcKw, baseRmseKw);
    const bySeason = {};
    for (let i = 0; i < rows.length; i += 1) {
      const sn = rows[i].season;
      if (!bySeason[sn]) bySeason[sn] = { a: [], p: [] };
      bySeason[sn].a.push(aKw[i]); bySeason[sn].p.push(pKw[i]);
    }
    return {
      samples: rows.length,
      ...overall,
      bySeason: Object.fromEntries(Object.entries(bySeason).map(([s, o]) => [s, { samples: o.a.length, ...computeForecastMetrics(o.a, o.p, site.dcKw, null) }])),
    };
  };

  // Bidirectional Cross-Site Zero-Shot Transfer + Within-Site Comparison
  const base9068 = computeForecastMetrics(te9068Cf.map((r) => r.yKw), te9068Cf.map((r) => r.naive24Kw), SITE_9068.dcKw, null).rmse;
  const base2107 = computeForecastMetrics(te2107Cf.map((r) => r.yKw), te2107Cf.map((r) => r.naive24Kw), SITE_2107.dcKw, null).rmse;

  const site9068Generalization = {
    site: SITE_9068,
    splitCounts: { train: tr9068Cf.length, val: va9068Cf.length, test: te9068Cf.length },
    gateWeightsFromVal: gate9068.stats,
    models: {
      seasonal_naive_24h: scoreCfModel(te9068Cf, SITE_9068, (r) => r.naive24Cf, null),
      history_only_ridge_within: scoreCfModel(te9068Cf, SITE_9068, (r) => m9068Hist.predict(r.featHistCf), base9068),
      nwp_ridge_within_9068: scoreCfModel(te9068Cf, SITE_9068, (r) => m9068Within.predict(r.featCf), base9068),
      regime_moe_within_9068: scoreCfModel(te9068Cf, SITE_9068, (r) => m9068Moe.predict({ bucket: r.bucket, feat: r.featCf }), base9068),
      regime_gated_nwp_naive_9068: scoreCfModel(te9068Cf, SITE_9068, (r) => gate9068.blend(r.bucket, clampKw(m9068Within.predict(r.featCf), r.elevDeg, 1.05), r.naive24Cf), base9068),
      zero_shot_transfer_from_2107_CA: scoreCfModel(te9068Cf, SITE_9068, (r) => m2107Within.predict(r.featCf), base9068),
    },
  };

  const site2107TransferComparison = {
    site: SITE_2107,
    splitCounts: { train: tr2107Cf.length, val: va2107Cf.length, test: te2107Cf.length },
    models: {
      seasonal_naive_24h: scoreCfModel(te2107Cf, SITE_2107, (r) => r.naive24Cf, null),
      history_only_ridge_within: scoreCfModel(te2107Cf, SITE_2107, (r) => m2107Hist.predict(r.featHistCf), base2107),
      nwp_ridge_within_2107: scoreCfModel(te2107Cf, SITE_2107, (r) => m2107Within.predict(r.featCf), base2107),
      zero_shot_transfer_from_9068_CO: scoreCfModel(te2107Cf, SITE_2107, (r) => m9068Within.predict(r.featCf), base2107),
    },
  };

  // Site 2 (9068) adaptive calibration across 7.5 months (Autumn -> Winter -> Spring!)
  const valS9068 = va9068Cf.map((r) => ({ tsMs: r.tsMs, bucket: r.bucket, pred: clampKw(m9068Within.predict(r.featCf), r.elevDeg, 1.05) * SITE_9068.dcKw, y: r.yKw }));
  const testS9068 = te9068Cf.map((r) => ({ tsMs: r.tsMs, bucket: r.bucket, pred: clampKw(m9068Within.predict(r.featCf), r.elevDeg, 1.05) * SITE_9068.dcKw, y: r.yKw }));
  const calibration9068 = evalCalibrationSuite(valS9068, testS9068, SITE_9068.dcKw * 1.05);

  // Site 2 (9068) drift diagnostics
  const cntB = (rows) => rows.reduce((a, r) => { a[r.bucket] = (a[r.bucket] || 0) + 1; return a; }, {});
  const drift9068 = {
    issuanceShift_trainToTest: computeIssuanceInputShift({
      refSeries: { irradiance: tr9068Cf.map((r) => r.ghiInst), tempC: tr9068Cf.map((r) => r.tempC), regimeCounts: cntB(tr9068Cf) },
      curSeries: { irradiance: te9068Cf.map((r) => r.ghiInst), tempC: te9068Cf.map((r) => r.tempC), regimeCounts: cntB(te9068Cf) },
    }),
    causalResidualDrift_valToTest: computeCausalResidualDrift({
      baselineResiduals: valS9068.map((r, i) => ({ err: r.pred - r.y, tempC: va9068Cf[i].tempC, poaWm2: va9068Cf[i].poaWm2, powerKw: r.y })),
      recentResiduals: testS9068.map((r, i) => ({ err: r.pred - r.y, tempC: te9068Cf[i].tempC, poaWm2: te9068Cf[i].poaWm2, powerKw: r.y })),
    }),
  };

  // Pick a strictly contiguous 1,200-hour Autumn-Winter window on PVDAQ 9068 (2024-10-01T00:00Z -> 2024-11-19T23:00Z) for MILP dispatch!
  const te9068ByMs = new Map(te9068Cf.map((r) => [r.tsMs, r]));
  let bestStart = null, bestLen = 0, curStart = null, curLen = 0;
  for (let ms = te9068Cf[0].tsMs; ms <= te9068Cf[te9068Cf.length - 1].tsMs; ms += HOUR_MS) {
    if (te9068ByMs.has(ms)) {
      if (curStart === null) { curStart = ms; curLen = 1; } else curLen += 1;
      if (curLen > bestLen) { bestLen = curLen; bestStart = curStart; }
    } else { curStart = null; curLen = 0; }
  }
  const disp9068Len = Math.min(1152, Math.floor(bestLen / 24) * 24);
  const disp9068Rows = [];
  for (let k = 0; k < disp9068Len; k += 1) disp9068Rows.push(te9068ByMs.get(bestStart + k * HOUR_MS));
  assert.ok(disp9068Rows.length >= 720, `Contiguous 9068 window too short: ${disp9068Rows.length}`);

  return {
    calibration2107ByModel,
    drift2107ByModel,
    site9068Generalization,
    site2107TransferComparison,
    calibration9068,
    drift9068,
    disp9068: {
      fromUtc: new Date(disp9068Rows[0].tsMs).toISOString(),
      toUtc: new Date(disp9068Rows[disp9068Rows.length - 1].tsMs).toISOString(),
      hours: disp9068Rows.length,
      longestAvailableContiguousHours: bestLen,
      actualKw: disp9068Rows.map((r) => r.yKw),
      tsList: disp9068Rows.map((r) => r.tsMs),
      preds: {
        seasonal_naive_24h: disp9068Rows.map((r) => r.naive24Kw),
        nwp_ridge_within_9068: disp9068Rows.map((r) => clampKw(m9068Within.predict(r.featCf), r.elevDeg, 1.05) * SITE_9068.dcKw),
        regime_gated_nwp_naive_9068: disp9068Rows.map((r) => clampKw(gate9068.blend(r.bucket, clampKw(m9068Within.predict(r.featCf), r.elevDeg, 1.05), r.naive24Cf), r.elevDeg, 1.05) * SITE_9068.dcKw),
        zero_shot_transfer_from_2107_CA: disp9068Rows.map((r) => clampKw(m2107Within.predict(r.featCf), r.elevDeg, 1.05) * SITE_9068.dcKw),
      },
    },
  };
}

// =========================================================================
// Dispatch runner for Site 2 (PVDAQ 9068, scaled 5x BESS: 5 MWh / 1.25 MW / 2.5 MW exp)
// =========================================================================
async function runDispatch9068(dispData) {
  const bess = {
    capacityKwh: 5000,
    maxChargeKw: 1250,
    maxDischargeKw: 1250,
    minSocPct: 15,
    maxSocPct: 95,
    initialSocPct: 50,
    roundTripEfficiencyPct: 90,
    maxGridImportKw: 1500,
    maxGridExportKw: 2500,
    degradationCostPerKwh: 0.015,
    curtailmentPenaltyPerKwh: 0.01,
    demandChargePerKwMonth: 0,
    terminalSocTargetPct: 50,
    enforceNoSimultaneous: true,
  };
  const selfDis = DEFAULT_PHYSICS_PARAMS.battery.selfDischargePerHour;
  const oneWayEff = Math.sqrt(0.90);
  const realizedSteps = dispData.tsList.map((ms, i) => {
    const ts = new Date(ms).toISOString();
    const exp = getCaTariff(ts, -7);
    return { ts, tsMs: ms, genKw: dispData.actualKw[i], loadKw: 0, importRate: round4(exp + 0.03), exportRate: exp };
  });
  const N = realizedSteps.length;
  const oraclePlan = await solveDispatchHorizon({ steps: realizedSteps, ...bess, demandChargeWeight: 0 });
  const oracleNet = -oraclePlan.costs.totalOperatingCost;
  let baseCurt = 0;
  for (const s of realizedSteps) baseCurt += Math.max(0, s.genKw - bess.maxGridExportKw);

  const out = {};
  const hourly = {};
  for (const [sid, predArr] of Object.entries(dispData.preds)) {
    let soc = bess.initialSocPct, pk = 0, rev = 0, impC = 0, degC = 0, curtC = 0, totCurt = 0, viol = 0;
    const hNet = new Array(N);
    for (let t = 0; t < N; t += 1) {
      const rem = Math.min(24, N - t);
      const fc = [];
      for (let k = 0; k < rem; k += 1) {
        const sr = realizedSteps[t + k];
        fc.push({ ts: sr.ts, genKw: predArr[t + k], loadKw: 0, importRate: sr.importRate, exportRate: sr.exportRate });
      }
      const plan = await solveDispatchHorizon({
        steps: fc, ...bess, initialSocPct: soc, selfDischargePerHour: selfDis,
        demandChargeWeight: N / 720, existingBillingPeakKw: pk,
        terminalConstraintMode: 'soft', terminalPenaltyPerKwh: 500, reserveEnergyKwh: 0,
      });
      const req = plan.feasible && plan.schedule.length ? plan.schedule[0].chargeKw - plan.schedule[0].dischargeKw : 0;
      const act = stepBatteryState({ socPct: soc, energyCapacityKwh: bess.capacityKwh, ratedPowerKw: bess.maxChargeKw, requestedNetKw: clamp(req, -bess.maxDischargeKw, bess.maxChargeKw), dtHours: 1, minSocPct: bess.minSocPct, maxSocPct: bess.maxSocPct, chargeEfficiency: oneWayEff, dischargeEfficiency: oneWayEff, selfDischargePerHour: selfDis });
      soc = act.nextSocPct;
      const net = -realizedSteps[t].genKw + act.actualPowerKw;
      const imp = Math.max(0, net), sur = Math.max(0, -net), exp = Math.min(sur, bess.maxGridExportKw), curt = Math.max(0, sur - exp);
      if (imp > pk) pk = imp;
      if (exp > bess.maxGridExportKw + 1e-3 || imp > bess.maxGridImportKw + 1e-3) viol += 1;
      const hr = exp * realizedSteps[t].exportRate, hi = imp * realizedSteps[t].importRate, hd = act.energyThroughputKwh * bess.degradationCostPerKwh, hc = curt * bess.curtailmentPenaltyPerKwh;
      rev += hr; impC += hi; degC += hd; curtC += hc; totCurt += curt;
      hNet[t] = hr - hi - hd - hc;
    }
    hourly[sid] = hNet;
    const netVal = rev - impC - degC - curtC;
    out[sid] = {
      strategyId: sid,
      netValueUsd: round2(netVal),
      regretVsOracleUsd: round2(oracleNet - netVal),
      curtailmentKwh: round2(totCurt),
      curtailmentAvoidedKwh: round2(baseCurt - totCurt),
      endSocPct: round2(soc),
      violations: viol,
    };
  }

  const naiveH = hourly.seasonal_naive_24h;
  const naiveNet = out.seasonal_naive_24h.netValueUsd;
  const fullDays = Math.floor(N / 24);
  const statsRaw = [];
  for (const sid of Object.keys(out)) {
    if (sid === 'seasonal_naive_24h') continue;
    const daily = [];
    for (let d = 0; d < fullDays; d += 1) {
      let s = 0;
      for (let h = 0; h < 24; h += 1) s += hourly[sid][d * 24 + h] - naiveH[d * 24 + h];
      daily.push(s);
    }
    out[sid].deltaVsNaiveUsd = round2(out[sid].netValueUsd - naiveNet);
    statsRaw.push({
      strategyId: sid,
      totalDeltaUsd: out[sid].deltaVsNaiveUsd,
      dailyBlocks: fullDays,
      ac1: lag1Autocorrelation(daily),
      wx: wilcoxonSignedRank(daily, { zeroTolerance: 0.01 }),
      sg: signTest(daily, { zeroTolerance: 0.01 }),
      bootL7Circ: movingBlockBootstrap(daily, { blockSize: 7, circular: true, resamples: 10000, seed: 20261227 }),
    });
  }
  const wxH = holmBonferroni(statsRaw.map((x) => ({ strategyId: x.strategyId, rawP: x.wx.pValueTwoSided })), 0.05);
  const sgH = holmBonferroni(statsRaw.map((x) => ({ strategyId: x.strategyId, rawP: x.sg.pValueTwoSided })), 0.05);
  return {
    window: { fromUtc: dispData.fromUtc, toUtc: dispData.toUtc, hours: N, fullDays },
    bess,
    oracleNetValueUsd: round2(oracleNet),
    strategies: out,
    statsVsNaive: Object.fromEntries(statsRaw.map((x, i) => [x.strategyId, { ...x, wxHolmAdjP: wxH[i].adjustedP, wxRejectHolm05: wxH[i].rejectAtAlpha05, sgHolmAdjP: sgH[i].adjustedP, sgRejectHolm05: sgH[i].rejectAtAlpha05 }])),
  };
}

console.log('Running Stage 2E analytics (Workstreams B, C, D across PVDAQ 2107 & PVDAQ 9068)...');
const t0 = performance.now();
const analytics = runAnalytics();
console.log(`Analytics complete (${((performance.now() - t0) / 1000).toFixed(1)}s). Running PVDAQ 9068 MILP dispatch (${analytics.disp9068.hours}h contiguous window)...`);
const dispatch9068 = await runDispatch9068(analytics.disp9068);
console.log(`Total Stage 2E elapsed: ${((performance.now() - t0) / 1000).toFixed(1)}s`);

const output = {
  schemaVersion: '1.0.0',
  phase: '6D-Stage2E',
  generatedAt: new Date().toISOString(),
  projectIdentity: 'Integration of AI and IoT for Smart Renewable Energy Management',
  sites: { site1: SITE_2107, site2: SITE_9068 },
  driftDiagnostics: { pvdaq_2107: analytics.drift2107ByModel, pvdaq_9068: analytics.drift9068 },
  adaptiveCalibration: { pvdaq_2107: analytics.calibration2107ByModel, pvdaq_9068: analytics.calibration9068 },
  generalizationAndCrossSiteTransfer: {
    site9068_withinAndTransferFrom2107: analytics.site9068Generalization,
    site2107_withinAndTransferFrom9068: analytics.site2107TransferComparison,
  },
  dispatch9068ScaledBess: dispatch9068,
};

const outPath = path.resolve('data/benchmarks/phase6d_stage2e_multisite_results.json');
fs.writeFileSync(outPath, JSON.stringify(output, null, 2));

console.log('\n=== STAGE 2E KEY RESULTS ===');
console.log('\n--- Adaptive Calibration (Daylight PICP / MeanWidth / Winkler, Target 90%) ---');
for (const m of MODELS_2107) {
  console.log(`\nPVDAQ 2107 [${m}]`);
  for (const [k, v] of Object.entries(analytics.calibration2107ByModel[m])) {
    const dl = v.metrics.daylight;
    console.log(`  ${k.padEnd(24)}: dl_PICP=${dl.picp} dl_W=${dl.meanWidthKw}kW Winkler=${dl.winklerScoreKw}kW | ${v.metrics.honestCoverageLabel}`);
  }
}
console.log('\nPVDAQ 9068 [gfs_seamless, 7.5-month Autumn+Winter+Spring test]');
for (const [k, v] of Object.entries(analytics.calibration9068)) {
  const dl = v.metrics.daylight;
  console.log(`  ${k.padEnd(24)}: dl_PICP=${dl.picp} dl_W=${dl.meanWidthKw}kW Winkler=${dl.winklerScoreKw}kW | ${v.metrics.honestCoverageLabel}`);
}

console.log('\n--- Cross-Site Generalization (Dimensionless CF, GFS) ---');
console.log('Site 9068 (CO, 4738 kW DC, single-axis tracker, Autumn+Winter+Spring test):');
for (const [k, v] of Object.entries(analytics.site9068Generalization.models)) {
  console.log(`  ${k.padEnd(32)}: rmse=${v.rmse}kW nmae=${v.nmaePct}% r2=${v.r2} skill=${v.skillScore} bias=${v.bias}kW`);
}
console.log('Site 2107 (CA, 893 kW DC, fixed 25°S, Autumn test):');
for (const [k, v] of Object.entries(analytics.site2107TransferComparison.models)) {
  console.log(`  ${k.padEnd(32)}: rmse=${v.rmse}kW nmae=${v.nmaePct}% r2=${v.r2} skill=${v.skillScore} bias=${v.bias}kW`);
}

console.log('\n--- Dispatch Site 2 (PVDAQ 9068, 5 MWh / 1.25 MW / 2.5 MW exp) ---');
console.log(`Window: ${dispatch9068.window.fromUtc} -> ${dispatch9068.window.toUtc} (${dispatch9068.window.hours}h, oracle=$${dispatch9068.oracleNetValueUsd})`);
for (const [k, v] of Object.entries(dispatch9068.strategies)) {
  const st = dispatch9068.statsVsNaive[k];
  const stTxt = st ? `dN=$${st.totalDeltaUsd} wx_p=${st.wx.pValueTwoSided} wxAdj=${st.wxHolmAdjP} L7=[${st.bootL7Circ.ci95LowUsd},${st.bootL7Circ.ci95HighUsd}] ac1=${st.ac1}` : 'REF';
  console.log(`  ${k.padEnd(32)}: net=$${v.netValueUsd} regret=$${v.regretVsOracleUsd} viol=${v.violations} | ${stTxt}`);
}
