/**
 * Phase 6D Stage 2F — Scale-Invariant Drift Detection, Cross-Site Adaptation,
 * and Decision-Focused / Uncertainty-Aware Dispatch Reliability Benchmark.
 *
 * Strictly preserves ALL Phase 5–6D Stage 2E artifacts, `driftMonitor.js`,
 * `adaptiveCalibration.js`, `solarPhysics.js`, `forecasting.js`, `lpOptimizer.js`,
 * original SIP archive, and live Track B.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clamp, DEFAULT_PHYSICS_PARAMS, stepBatteryState } from '../backend/src/services/physics.js';
import { computeForecastMetrics, fitRidgeRegression } from '../backend/src/services/forecasting.js';
import { computeSolarPosition, convertNwpToPvAcKw, transposeToPoa } from '../backend/src/services/solarPhysics.js';
import { classifyCausalForecastRegime } from '../backend/src/services/solarRegimes.js';
import { detectPageHinkleyDrift } from '../backend/src/services/driftMonitor.js';
import {
  evaluateScaleInvariantDrift,
  fitResidualScaleBaseline,
  normalizeResidualStream,
  runEwmaControlChart,
  runNormalizedPageHinkley,
  runRollingScaleRatioDetector,
  runTabularCusum,
  scoreDetectorPerformance,
} from '../backend/src/services/scaleInvariantDrift.js';
import {
  diagnoseTransferAsymmetry,
  fitAffineCalibration,
  fitOffsetCalibration,
  fitPriorAnchoredRidge,
} from '../backend/src/services/crossSiteAdaptation.js';
import {
  buildCausalDispatchForecastSeries,
  diagnoseForecastDispatchLink,
  fitWeightedRidgeRegression,
} from '../backend/src/services/dispatchReliability.js';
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
const SITE_2107 = { id: 'pvdaq_2107', lat: 38.996306, lon: -122.134111, dcKw: 893.0, acKw: 704.8, tiltDeg: 25, azDeg: 180, exportCapKw: 500, utcOffsetH: -7, mount: 'fixed_25S' };
const SITE_9068 = { id: 'pvdaq_9068', lat: 40.3864, lon: -104.5512, dcKw: 4738.0, acKw: 3820.0, exportCapKw: 2500, utcOffsetH: -7, mount: 'single_axis_tracker' };
const FEATURE_NAMES_CF = [
  'ghi_inst_kwm2', 'dni_inst_kwm2', 'dhi_inst_kwm2',
  'temp_norm', 'cloud_frac', 'wind_norm', 'ghi_x_temp',
  'sin_elev', 'lag24_cf', 'lag168_cf', 'ma24_cf',
  'hr_sin', 'hr_cos', 'doy_sin', 'doy_cos',
];

const round2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
const round3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);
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

function mean(arr) {
  return arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : null;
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

function seededNormalGenerator(seed = 20261227) {
  let s = seed >>> 0;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return Math.max(1e-9, s / 4294967296); };
  return () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());
}

// =========================================================================
// Load datasets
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
  const yAcNorm = clamp(yKw / site.acKw, 0, 1.05);
  const lag24Cf = clamp(Math.max(0, o.powerKw) / site.dcKw, 0, 1.05);
  const lag168Cf = clamp(Math.max(0, b168.powerKw) / site.dcKw, 0, 1.05);
  const ma24Cf = clamp(ma24 / site.dcKw, 0, 1.05);
  const localHr = (new Date(tsMs).getUTCHours() + site.utcOffsetH + 24) % 24;
  const reg = classifyCausalForecastRegime({
    forecastGhiWm2: n.ghiInst, forecastPoaWm2: n.ghiInst, forecastCloudCoverPct: n.cloudPct,
    forecastBaseAcKw: yCf > 0 ? lag24Cf * site.dcKw : 0, solarPos: sp,
    ratedDcKw: site.dcKw, exportCapKw: site.exportCapKw, localHour: localHr,
  });
  return {
    tsMs, tsIso: new Date(tsMs).toISOString(), season: seasonOfMs(tsMs), localHr,
    elevDeg: sp.elevationDeg, bucket: reg.routingBucket,
    yKw, yCf, yAcNorm, naive24Kw: Math.max(0, o.powerKw), naive24Cf: lag24Cf,
    ghiInst: n.ghiInst, dniInst: n.dniInst, dhiInst: n.dhiInst, tempC: n.tempC, cloudPct: n.cloudPct, windMs: n.windMs, poaWm2: t.poaWm2,
    exportRate: getCaTariff(new Date(tsMs).toISOString(), site.utcOffsetH),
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
// WORKSTREAM A — Synthetic Monte Carlo & 1/5/10 MW Scale-Invariance Study
// =========================================================================
function runWorkstreamASynthetic() {
  const randn = seededNormalGenerator(20261227);
  const trials = 50;
  const scenarios = [
    { name: 'stationary_iid', driftStart: null, gen: (i) => randn() * 0.04 },
    { name: 'abrupt_plus_1sigma', driftStart: 120, gen: (i) => randn() * 0.04 + (i >= 120 ? 0.04 : 0) },
    { name: 'abrupt_plus_2sigma', driftStart: 120, gen: (i) => randn() * 0.04 + (i >= 120 ? 0.08 : 0) },
    { name: 'gradual_ramp_to_2sigma', driftStart: 120, gen: (i) => randn() * 0.04 + (i >= 120 ? Math.min(0.08, (i - 120) * 0.0008) : 0) },
    { name: 'variance_inflation_2_5x', driftStart: 120, gen: (i) => randn() * (i >= 120 ? 0.10 : 0.04) },
  ];

  const detectorNames = ['normalized_page_hinkley', 'tabular_cusum', 'ewma_control_chart', 'rolling_scale_ratio'];
  const summary = {};

  for (const sc of scenarios) {
    const acc = Object.fromEntries(detectorNames.map((d) => [d, { fpEpisodes: 0, detected: 0, delays: [], totalEpisodes: 0 }]));
    const legacy1Mw = { fpEpisodes: 0, detected: 0, totalAlarms: 0 };
    const legacy10Mw = { fpEpisodes: 0, detected: 0, totalAlarms: 0 };

    for (let tr = 0; tr < trials; tr += 1) {
      const baseZ = Array.from({ length: 240 }, () => randn() * 0.04);
      const stZ = Array.from({ length: 300 }, (_, i) => sc.gen(i));
      const baseRows = baseZ.map((z, i) => ({ tsMs: i * HOUR_MS, err: z * 5000, bucket: 'clear' }));
      const stRows = stZ.map((z, i) => ({ tsMs: (240 + i) * HOUR_MS, err: z * 5000, bucket: 'clear' }));
      const res = evaluateScaleInvariantDrift({ baselineRows: baseRows, streamRows: stRows, dcCapacityKw: 5000, normalization: 'standardized_baseline' });

      for (const d of detectorNames) {
        const s = scoreDetectorPerformance(res.predictionErrorDrift.detectors[d], sc.driftStart);
        acc[d].fpEpisodes += s.falsePositiveEpisodes;
        acc[d].totalEpisodes += s.totalConfirmedEpisodes;
        if (s.detected) { acc[d].detected += 1; acc[d].delays.push(s.detectionDelaySamples); }
      }

      const l1 = detectPageHinkleyDrift(stZ.map((z) => z * 1000));
      const l10 = detectPageHinkleyDrift(stZ.map((z) => z * 10000));
      legacy1Mw.totalAlarms += l1.alarmCount;
      legacy10Mw.totalAlarms += l10.alarmCount;
      if (sc.driftStart === null) {
        legacy1Mw.fpEpisodes += l1.alarmCount;
        legacy10Mw.fpEpisodes += l10.alarmCount;
      } else {
        if (l1.driftDetected) legacy1Mw.detected += 1;
        if (l10.driftDetected) legacy10Mw.detected += 1;
      }
    }

    const med = (arr) => {
      if (!arr.length) return null;
      const s = [...arr].sort((a, b) => a - b);
      return s[Math.floor(s.length / 2)];
    };
    summary[sc.name] = {
      trials,
      driftStartIdx: sc.driftStart,
      detectors: Object.fromEntries(detectorNames.map((d) => [d, {
        avgFalsePositiveEpisodesPerTrial: round3(acc[d].fpEpisodes / trials),
        detectionRatePct: sc.driftStart !== null ? round2((acc[d].detected / trials) * 100) : null,
        medianDetectionDelaySamples: med(acc[d].delays),
        avgTotalEpisodesPerTrial: round3(acc[d].totalEpisodes / trials),
      }])),
      legacyRawKwPageHinkley: {
        avgAlarmsAt1Mw: round2(legacy1Mw.totalAlarms / trials),
        avgAlarmsAt10Mw: round2(legacy10Mw.totalAlarms / trials),
        scaleInflationFactor: round2((legacy10Mw.totalAlarms / trials) / Math.max(0.01, legacy1Mw.totalAlarms / trials)),
      },
    };
  }

  // Exact 1 / 5 / 10 MW equivalence proof vector
  const bProto = Array.from({ length: 240 }, () => randn() * 0.04);
  const sProto = Array.from({ length: 240 }, (_, i) => randn() * 0.04 + (i >= 100 ? 0.08 : 0));
  const scaleCheck = [1000, 5000, 10000].map((cap) => {
    const r = evaluateScaleInvariantDrift({
      baselineRows: bProto.map((z, i) => ({ tsMs: i * HOUR_MS, err: z * cap, bucket: 'clear' })),
      streamRows: sProto.map((z, i) => ({ tsMs: (240 + i) * HOUR_MS, err: z * cap, bucket: 'clear' })),
      dcCapacityKw: cap,
      normalization: 'standardized_baseline',
    });
    const leg = detectPageHinkleyDrift(sProto.map((z) => z * cap));
    return {
      dcCapacityKw: cap,
      legacyRawKwAlarms: leg.alarmCount,
      newCusumEpisodes: r.predictionErrorDrift.detectors.tabular_cusum.confirmedEpisodeCount,
      newCusumFirstIdx: r.predictionErrorDrift.detectors.tabular_cusum.firstConfirmedIdx,
      newPhEpisodes: r.predictionErrorDrift.detectors.normalized_page_hinkley.confirmedEpisodeCount,
      newPhFirstIdx: r.predictionErrorDrift.detectors.normalized_page_hinkley.firstConfirmedIdx,
      newEwmaEpisodes: r.predictionErrorDrift.detectors.ewma_control_chart.confirmedEpisodeCount,
      newScaleRatioEpisodes: r.predictionErrorDrift.detectors.rolling_scale_ratio.confirmedEpisodeCount,
    };
  });

  return { monteCarlo: summary, scaleEquivalence1_5_10MW: scaleCheck };
}

// =========================================================================
// Causal ACI radius series helper (identical to Stage 2E adaptiveCalibration)
// =========================================================================
function computeCausalAciRadii(valStream, testStream, { windowHours = 336, revealLagSteps = 24, coverageTarget = 0.90, gamma = 0.02, minSamples = 40, maxBound = 1000 } = {}) {
  const alphaTarget = 1 - coverageTarget;
  const combined = [...valStream, ...testStream];
  const quantile = (arr, q) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    return s[clamp(Math.floor(s.length * q), 0, s.length - 1)];
  };
  const fallbackErrs = valStream.filter((r) => r.bucket !== 'night').map((r) => Math.abs(r.y - r.pred));
  const fallbackRad = fallbackErrs.length ? quantile(fallbackErrs, coverageTarget) : 0;

  let alphaT = alphaTarget;
  let lastRevealed = -1;
  const emitted = new Array(combined.length).fill(null);
  const startIdx = valStream.length;
  const testRadii = [];

  for (let i = startIdx; i < combined.length; i += 1) {
    const revTo = i - revealLagSteps;
    while (lastRevealed < revTo) {
      lastRevealed += 1;
      const e = emitted[lastRevealed];
      if (e && e.bucket !== 'night') {
        const miss = (e.y < e.lo || e.y > e.hi) ? 1 : 0;
        alphaT = clamp(alphaT + gamma * (alphaTarget - miss), 0.005, 0.50);
      }
    }
    const cur = combined[i];
    if (cur.bucket === 'night') {
      emitted[i] = { ...cur, lo: 0, hi: 0 };
      testRadii.push(0);
      continue;
    }
    const endExcl = Math.max(0, i - revealLagSteps + 1);
    const beg = Math.max(0, endExcl - windowHours);
    const errs = [];
    for (let j = beg; j < endExcl; j += 1) {
      if (combined[j].bucket !== 'night') errs.push(Math.abs(combined[j].y - combined[j].pred));
    }
    const rad = errs.length >= minSamples ? quantile(errs, clamp(1 - alphaT, 0.50, 0.995)) : fallbackRad;
    emitted[i] = { ...cur, lo: clamp(cur.pred - rad, 0, maxBound), hi: clamp(cur.pred + rad, 0, maxBound) };
    testRadii.push(rad);
  }
  return testRadii;
}

// =========================================================================
// WORKSTREAM C — Rolling MILP Dispatch Runner
// =========================================================================
async function runDispatchScenario({ name, realizedSteps, bess, strategiesPreds, maxBoundKw, exportCapKw }) {
  const selfDis = DEFAULT_PHYSICS_PARAMS.battery.selfDischargePerHour;
  const oneWayEff = Math.sqrt(bess.roundTripEfficiencyPct / 100);
  const N = realizedSteps.length;

  const oraclePlan = await solveDispatchHorizon({ steps: realizedSteps, ...bess, demandChargeWeight: 0 });
  const oracleNet = -oraclePlan.costs.totalOperatingCost;
  let baseCurt = 0;
  for (const s of realizedSteps) baseCurt += Math.max(0, s.genKw - exportCapKw);

  const strategies = {};
  const hourly = {};

  for (const [sid, predArr] of Object.entries(strategiesPreds)) {
    let soc = bess.initialSocPct, pk = 0, rev = 0, impC = 0, degC = 0, curtC = 0, totCurt = 0, viol = 0;
    const hNet = new Array(N);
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
      const req = plan.feasible && plan.schedule.length ? plan.schedule[0].chargeKw - plan.schedule[0].dischargeKw : 0;
      const act = stepBatteryState({ socPct: soc, energyCapacityKwh: bess.capacityKwh, ratedPowerKw: bess.maxChargeKw, requestedNetKw: clamp(req, -bess.maxDischargeKw, bess.maxChargeKw), dtHours: 1, minSocPct: bess.minSocPct, maxSocPct: bess.maxSocPct, chargeEfficiency: oneWayEff, dischargeEfficiency: oneWayEff, selfDischargePerHour: selfDis });
      soc = act.nextSocPct;
      const net = -realizedSteps[t].genKw + act.actualPowerKw;
      const imp = Math.max(0, net), sur = Math.max(0, -net), exp = Math.min(sur, exportCapKw), curt = Math.max(0, sur - exp);
      if (imp > pk) pk = imp;
      if (exp > exportCapKw + 1e-3 || imp > bess.maxGridImportKw + 1e-3) viol += 1;
      const hr = exp * realizedSteps[t].exportRate, hi = imp * realizedSteps[t].importRate, hd = act.energyThroughputKwh * bess.degradationCostPerKwh, hc = curt * bess.curtailmentPenaltyPerKwh;
      rev += hr; impC += hi; degC += hd; curtC += hc; totCurt += curt;
      hNet[t] = hr - hi - hd - hc;
    }
    hourly[sid] = hNet;
    const netVal = rev - impC - degC - curtC;
    strategies[sid] = {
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
  const naiveNet = strategies.seasonal_naive_24h.netValueUsd;
  const fullDays = Math.floor(N / 24);
  const actualArr = realizedSteps.map((s) => s.genKw);
  const expRates = realizedSteps.map((s) => s.exportRate);
  const statsRaw = [];
  const diagnostics = {};

  for (const sid of Object.keys(strategies)) {
    if (sid === 'seasonal_naive_24h') continue;
    const daily = [];
    for (let d = 0; d < fullDays; d += 1) {
      let s = 0;
      for (let h = 0; h < 24; h += 1) s += hourly[sid][d * 24 + h] - naiveH[d * 24 + h];
      daily.push(s);
    }
    strategies[sid].deltaVsNaiveUsd = round2(strategies[sid].netValueUsd - naiveNet);
    diagnostics[sid] = diagnoseForecastDispatchLink({
      actualKw: actualArr,
      predKw: strategiesPreds[sid],
      naiveKw: strategiesPreds.seasonal_naive_24h,
      exportRates: expRates,
      exportCapKw,
      dailyDeltasVsNaive: daily,
      peakRateThreshold: 0.12,
    });
    statsRaw.push({
      strategyId: sid,
      totalDeltaUsd: strategies[sid].deltaVsNaiveUsd,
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
    name,
    hours: N,
    fullDays,
    fromUtc: realizedSteps[0].ts,
    toUtc: realizedSteps[N - 1].ts,
    bess,
    oracleNetValueUsd: round2(oracleNet),
    strategies,
    statsVsNaive: Object.fromEntries(statsRaw.map((x, i) => [x.strategyId, {
      ...x,
      wxHolmAdjP: wxH[i].adjustedP,
      wxRejectHolm05: wxH[i].rejectAtAlpha05,
      sgHolmAdjP: sgH[i].adjustedP,
      sgRejectHolm05: sgH[i].rejectAtAlpha05,
    }])),
    diagnosticsVsNaive: diagnostics,
  };
}

// =========================================================================
// MAIN EXECUTION
// =========================================================================
const t0 = performance.now();
console.log('=== GridLens Phase 6D Stage 2F ===');
const s2107 = loadSite2107();
const s9068 = loadSite9068();

const pre2107 = [...s2107.pv.keys()].filter((ms) => ms >= Date.parse('2024-03-07T00:00:00Z') && ms < Date.parse('2024-09-15T05:00:00Z')).sort((a, b) => a - b);
const trCut2107 = pre2107[Math.floor(pre2107.length * 0.75)];
const tr2107Ms = pre2107.filter((ms) => ms <= trCut2107);
const va2107Ms = pre2107.filter((ms) => ms > trCut2107 + 24 * HOUR_MS);
const te2107Ms = [];
for (let ms = Date.parse('2024-09-15T05:00:00Z'); ms <= Date.parse('2024-11-02T06:00:00Z'); ms += HOUR_MS) te2107Ms.push(ms);

const all9068 = [...s9068.pv.keys()].sort((a, b) => a - b);
const tr9068Ms = all9068.filter((ms) => ms >= Date.parse('2024-01-19T12:00:00Z') && ms <= Date.parse('2024-07-31T23:00:00Z'));
const va9068Ms = all9068.filter((ms) => ms >= Date.parse('2024-08-02T00:00:00Z') && ms < Date.parse('2024-09-15T00:00:00Z'));
const te9068Ms = all9068.filter((ms) => ms >= Date.parse('2024-09-15T00:00:00Z'));

// --- WORKSTREAM A: Scale-Invariant Drift (Synthetic + Real Multi-Site) ---
console.log('[1/3] Running Workstream A (Scale-Invariant Drift Detection)...');
const wsASynthetic = runWorkstreamASynthetic();

const tr2107Cf = tr2107Ms.map((ms) => buildCfRow(SITE_2107, s2107.pv, s2107.nwp.gfs_seamless, ms)).filter(Boolean);
const va2107Cf = va2107Ms.map((ms) => buildCfRow(SITE_2107, s2107.pv, s2107.nwp.gfs_seamless, ms)).filter(Boolean);
const te2107Cf = te2107Ms.map((ms) => buildCfRow(SITE_2107, s2107.pv, s2107.nwp.gfs_seamless, ms)).filter(Boolean);

const tr9068Cf = tr9068Ms.map((ms) => buildCfRow(SITE_9068, s9068.pv, s9068.nwp, ms)).filter(Boolean);
const va9068Cf = va9068Ms.map((ms) => buildCfRow(SITE_9068, s9068.pv, s9068.nwp, ms)).filter(Boolean);
const te9068Cf = te9068Ms.map((ms) => buildCfRow(SITE_9068, s9068.pv, s9068.nwp, ms)).filter(Boolean);

const m2107Within = fitRidgeRegression(tr2107Cf.map((r) => r.featCf), tr2107Cf.map((r) => r.yCf), 1.5);
const m2107Hist = fitRidgeRegression(tr2107Cf.map((r) => r.featHistCf), tr2107Cf.map((r) => r.yCf), 1.5);
const m9068Within = fitRidgeRegression(tr9068Cf.map((r) => r.featCf), tr9068Cf.map((r) => r.yCf), 1.5);
const m9068Hist = fitRidgeRegression(tr9068Cf.map((r) => r.featHistCf), tr9068Cf.map((r) => r.yCf), 1.5);

const mkDriftRows = (rows, model, site) => rows.map((r) => ({
  tsMs: r.tsMs,
  bucket: r.bucket,
  err: clampKw(model.predict(r.featCf), r.elevDeg, 1.05) * site.dcKw - r.yKw,
  tempC: r.tempC,
  poaWm2: r.poaWm2,
  powerKw: r.yKw,
}));
const mkFeatSeries = (rows) => ({
  irradiance: rows.map((r) => r.ghiInst),
  tempC: rows.map((r) => r.tempC),
  regimeCounts: rows.reduce((a, r) => { a[r.bucket] = (a[r.bucket] || 0) + 1; return a; }, {}),
});

const realDriftResults = {};
for (const [label, site, trR, vaR, teR, mdl] of [
  ['pvdaq_2107_gfs', SITE_2107, tr2107Cf, va2107Cf, te2107Cf, m2107Within],
  ['pvdaq_9068_gfs', SITE_9068, tr9068Cf, va9068Cf, te9068Cf, m9068Within],
]) {
  const bRows = mkDriftRows(vaR, mdl, site);
  const cRows = mkDriftRows(teR, mdl, site);
  const legacyPh = detectPageHinkleyDrift(cRows.map((r) => r.err));
  const modes = ['capacity_normalized', 'standardized_baseline', 'robust_rolling_mad', 'adaptive_regime_standardized'];
  realDriftResults[label] = {
    dcCapacityKw: site.dcKw,
    valSamples: bRows.length,
    testSamples: cRows.length,
    legacyStage2eRawKwAlarms: legacyPh.alarmCount,
    byNormalization: Object.fromEntries(modes.map((mode) => {
      const ev = evaluateScaleInvariantDrift({
        baselineRows: bRows,
        streamRows: cRows,
        dcCapacityKw: site.dcKw,
        normalization: mode,
        featureRefSeries: mkFeatSeries(trR),
        featureCurSeries: mkFeatSeries(teR),
      });
      return [mode, {
        scaleMeta: ev.scaleInvarianceMetadata,
        featureShiftSeverity: ev.featureDistributionDrift.severity,
        irrPsi: ev.featureDistributionDrift.irradiance.psi,
        tmpPsi: ev.featureDistributionDrift.ambientTempC.psi,
        errorDriftStatus: ev.predictionErrorDrift.status,
        biasShiftPctDc: ev.predictionErrorDrift.biasShiftPctDc,
        rmsePctDc: ev.predictionErrorDrift.rmsePctDc,
        rmseRatio: ev.predictionErrorDrift.rmseRatio,
        warmYieldDropPct: ev.predictionErrorDrift.normalizedSpecificYield.warmYieldDropPct,
        detectors: Object.fromEntries(Object.entries(ev.predictionErrorDrift.detectors).map(([dk, dv]) => [dk, {
          currentState: dv.currentState,
          confirmedEpisodeCount: dv.confirmedEpisodeCount,
          warningOnlyCount: dv.warningOnlyCount,
          unresolvedCount: dv.unresolvedCount,
          firstConfirmedIdx: dv.firstConfirmedIdx,
        }])),
      }];
    })),
  };
}

// --- WORKSTREAM B: Cross-Site Adaptation & Asymmetry Decomposition ---
console.log('[2/3] Running Workstream B (Cross-Site Adaptation & Asymmetry Diagnostics)...');

const sitePhysicalProfile = (rows, site) => {
  const dl = rows.filter((r) => r.elevDeg > 2);
  const shoulder = rows.filter((r) => r.elevDeg > 2 && r.elevDeg <= 20 && r.ghiInst >= 100);
  const midday = rows.filter((r) => r.elevDeg > 40 && r.ghiInst >= 400);
  const sortCf = dl.map((r) => r.yCf).sort((a, b) => a - b);
  return {
    siteId: site.id,
    mount: site.mount,
    dcKw: site.dcKw,
    acKw: site.acKw,
    acToDcRatio: round4(site.acKw / site.dcKw),
    daylightHours: dl.length,
    daylightMeanCf: round4(mean(dl.map((r) => r.yCf))),
    daylightP95Cf: sortCf.length ? round4(sortCf[Math.floor(sortCf.length * 0.95)]) : null,
    shoulderCfPerGhiKwm2: round4(mean(shoulder.map((r) => r.yCf / (r.ghiInst / 1000)))),
    middayCfPerGhiKwm2: round4(mean(midday.map((r) => r.yCf / (r.ghiInst / 1000)))),
    meanTempDaylightC: round2(mean(dl.map((r) => r.tempC))),
  };
};

function runAdaptationDirection({ dirName, srcSite, tgtSite, srcTr, tgtTr, tgtVa, tgtTe, srcM, tgtM, tgtHistM }) {
  const baseRmse = computeForecastMetrics(tgtTe.map((r) => r.yKw), tgtTe.map((r) => r.naive24Kw), tgtSite.dcKw, null).rmse;
  const score = (fn) => {
    const a = tgtTe.map((r) => r.yKw);
    const p = tgtTe.map((r) => clampKw(fn(r), r.elevDeg, 1.05) * tgtSite.dcKw);
    return computeForecastMetrics(a, p, tgtSite.dcKw, baseRmse);
  };

  // Validate prior-anchored lambda strictly on target validation set (NEVER target test!)
  const pickLambda = (adaptSlice) => {
    const cands = [1, 5, 20, 50, 150, 500];
    let bestL = 50, bestMse = Infinity;
    for (const lam of cands) {
      const m = fitPriorAnchoredRidge(adaptSlice.map((r) => r.featCf), adaptSlice.map((r) => r.yCf), srcM, { lambda: lam });
      const mse = tgtVa.reduce((s, r) => s + (clampKw(m.predict(r.featCf), r.elevDeg, 1.05) - r.yCf) ** 2, 0) / tgtVa.length;
      if (mse < bestMse) { bestMse = mse; bestL = lam; }
    }
    return bestL;
  };

  const budgetsHours = [
    { label: '7d_168h', hours: 168 },
    { label: '14d_336h', hours: 336 },
    { label: '30d_720h', hours: 720 },
    { label: '60d_1440h', hours: 1440 },
    { label: 'full_target_train', hours: tgtTr.length },
  ];

  const byBudget = {};
  for (const b of budgetsHours) {
    // Strictly prefix of TARGET TRAINING set (or full target train)! Never touches test!
    // Use latest K hours of target training so seasonal alignment is realistic for calibration/fine-tune
    const slice = b.hours >= tgtTr.length ? tgtTr : tgtTr.slice(tgtTr.length - b.hours);
    const sX = slice.map((r) => r.featCf);
    const sY = slice.map((r) => r.yCf);
    const srcPredS = slice.map((r) => srcM.predict(r.featCf));

    const offCal = fitOffsetCalibration(srcPredS, sY);
    const affCal = fitAffineCalibration(srcPredS, sY, { lambdaSlope: 2.0 });
    const lamVal = pickLambda(slice);
    const paRidge = fitPriorAnchoredRidge(sX, sY, srcM, { lambda: lamVal });
    const tgtOnly = slice.length >= 25 ? fitRidgeRegression(sX, sY, 1.5) : null;

    byBudget[b.label] = {
      samples: slice.length,
      fromUtc: slice[0].tsIso,
      toUtc: slice[slice.length - 1].tsIso,
      valSelectedLambda: lamVal,
      offset_1param: score((r) => offCal.predict(srcM.predict(r.featCf))),
      affine_2param: { slope: round4(affCal.slope), intercept: round4(affCal.intercept), ...score((r) => affCal.predict(srcM.predict(r.featCf))) },
      prior_anchored_finetune: score((r) => paRidge.predict(r.featCf)),
      target_only_scratch: tgtOnly ? score((r) => tgtOnly.predict(r.featCf)) : null,
    };
  }

  // Also compare AC-ceiling normalization (`y / acKw`) zero-shot vs DC-capacity (`y / dcKw`)
  const srcMAc = fitRidgeRegression(srcTr.map((r) => r.featCf), srcTr.map((r) => r.yAcNorm), 1.5);
  const acZeroShot = computeForecastMetrics(
    tgtTe.map((r) => r.yKw),
    tgtTe.map((r) => clampKw(srcMAc.predict(r.featCf), r.elevDeg, 1.05) * tgtSite.acKw),
    tgtSite.dcKw,
    baseRmse
  );

  const asymDiag = diagnoseTransferAsymmetry({
    sourceName: srcSite.id,
    targetName: tgtSite.id,
    sourceTrainX: srcTr.map((r) => r.featCf),
    targetTrainX: tgtTr.map((r) => r.featCf),
    targetTestX: tgtTe.map((r) => r.featCf),
    sourceTrainY: srcTr.map((r) => r.yCf),
    targetTestY: tgtTe.map((r) => r.yCf),
    featureNames: FEATURE_NAMES_CF,
    sourceModel: srcM,
    targetModel: tgtM,
  });

  return {
    direction: dirName,
    baselineNaiveRmseKw: baseRmse,
    zeroShotDcNormalized: score((r) => srcM.predict(r.featCf)),
    zeroShotAcCeilingNormalized: acZeroShot,
    targetHistoryOnlyFull: score((r) => tgtHistM.predict(r.featHistCf)),
    targetSiteSpecificFull: score((r) => tgtM.predict(r.featCf)),
    adaptationByTargetBudget: byBudget,
    asymmetryDecomposition: asymDiag,
  };
}

const wsB = {
  physicalProfiles: {
    pvdaq_2107_train: sitePhysicalProfile(tr2107Cf, SITE_2107),
    pvdaq_2107_test: sitePhysicalProfile(te2107Cf, SITE_2107),
    pvdaq_9068_train: sitePhysicalProfile(tr9068Cf, SITE_9068),
    pvdaq_9068_test: sitePhysicalProfile(te9068Cf, SITE_9068),
  },
  transfer_2107_to_9068: runAdaptationDirection({
    dirName: '2107_CA_fixed -> 9068_CO_tracker',
    srcSite: SITE_2107, tgtSite: SITE_9068,
    srcTr: tr2107Cf, tgtTr: tr9068Cf, tgtVa: va9068Cf, tgtTe: te9068Cf,
    srcM: m2107Within, tgtM: m9068Within, tgtHistM: m9068Hist,
  }),
  transfer_9068_to_2107: runAdaptationDirection({
    dirName: '9068_CO_tracker -> 2107_CA_fixed',
    srcSite: SITE_9068, tgtSite: SITE_2107,
    srcTr: tr9068Cf, tgtTr: tr2107Cf, tgtVa: va2107Cf, tgtTe: te2107Cf,
    srcM: m9068Within, tgtM: m2107Within, tgtHistM: m2107Hist,
  }),
};

// --- WORKSTREAM C: Decision-Focused & Uncertainty-Aware Dispatch ---
console.log('[3/3] Running Workstream C (Uncertainty-Aware & Tariff-Weighted MILP Dispatch)...');

const buildDispatchInputs = (site, trCf, vaCf, teRows) => {
  // 1. Standard unweighted Ridge (on DC capacity CF)
  const mStd = fitRidgeRegression(trCf.map((r) => r.featCf), trCf.map((r) => r.yCf), 1.5);
  // 2. Tariff-weighted Ridge (known deterministic ToU rates ONLY — zero target leakage!)
  const wTrain = trCf.map((r) => r.exportRate / 0.04); // 1.0 off-peak, 2.0 eve, 4.5 peak 16-21h
  const mTariff = fitWeightedRidgeRegression(trCf.map((r) => r.featCf), trCf.map((r) => r.yCf), wTrain, 1.5);

  const valStream = vaCf.map((r) => ({ tsMs: r.tsMs, bucket: r.bucket, pred: clampKw(mStd.predict(r.featCf), r.elevDeg, 1.05) * site.dcKw, y: r.yKw }));
  const teStream = teRows.map((r) => ({ tsMs: r.tsMs, bucket: r.bucket, pred: clampKw(mStd.predict(r.featCf), r.elevDeg, 1.05) * site.dcKw, y: r.yKw }));
  const aciRadii = computeCausalAciRadii(valStream, teStream, { windowHours: 336, revealLagSteps: 24, coverageTarget: 0.90, gamma: 0.02, maxBound: site.dcKw * 1.05 });

  const stdKw = teStream.map((r) => r.pred);
  const tariffKw = teRows.map((r) => clampKw(mTariff.predict(r.featCf), r.elevDeg, 1.05) * site.dcKw);
  const naiveKw = teRows.map((r) => r.naive24Kw);
  const actualKw = teRows.map((r) => r.yKw);
  const elevArr = teRows.map((r) => r.elevDeg);
  const maxB = site.dcKw * 1.05;

  const realizedSteps = teRows.map((r) => ({
    ts: r.tsIso, tsMs: r.tsMs, genKw: r.yKw, loadKw: 0,
    importRate: round4(r.exportRate + 0.03), exportRate: r.exportRate,
  }));

  const strategiesPreds = {
    seasonal_naive_24h: naiveKw,
    nwp_ridge_point: stdKw,
    tariff_weighted_nwp_ridge: tariffKw,
    aci_lower_hedge_025: buildCausalDispatchForecastSeries({ predKw: stdKw, naiveKw, actualKw, elevDeg: elevArr, aciRadiusKw: aciRadii, maxBoundKw: maxB, policy: 'conservative_lower_hedge', param: 0.25 }),
    aci_lower_hedge_050: buildCausalDispatchForecastSeries({ predKw: stdKw, naiveKw, actualKw, elevDeg: elevArr, aciRadiusKw: aciRadii, maxBoundKw: maxB, policy: 'conservative_lower_hedge', param: 0.50 }),
    aci_uncertainty_gated_blend: buildCausalDispatchForecastSeries({ predKw: stdKw, naiveKw, actualKw, elevDeg: elevArr, aciRadiusKw: aciRadii, maxBoundKw: maxB, policy: 'uncertainty_gated_blend', param: 1.0 }),
    causal_rolling_bias_corrected: buildCausalDispatchForecastSeries({ predKw: stdKw, naiveKw, actualKw, elevDeg: elevArr, aciRadiusKw: aciRadii, maxBoundKw: maxB, policy: 'causal_rolling_bias_correction', revealLagSteps: 24, biasWindowHours: 336 }),
  };

  return { realizedSteps, strategiesPreds, maxBoundKw: maxB, meanAciRadiusKw: round2(mean(aciRadii.filter((r) => r > 0))) };
};

// Pick longest contiguous daily-aligned slice from each site's test period
const contiguousSlice = (rows, maxHours = 1152) => {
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
};

// Note: PVDAQ 2107 test has ~1,154h; check contiguous rows with valid NWP
const te2107Disp = contiguousSlice(te2107Cf, 1152);
const te9068Disp = contiguousSlice(te9068Cf, 1152);

const d2107In = buildDispatchInputs(SITE_2107, tr2107Cf, va2107Cf, te2107Disp);
const d9068In = buildDispatchInputs(SITE_9068, tr9068Cf, va9068Cf, te9068Disp);

const bess2107Ref = {
  capacityKwh: 1000, maxChargeKw: 250, maxDischargeKw: 250, minSocPct: 15, maxSocPct: 95,
  initialSocPct: 50, roundTripEfficiencyPct: 90, maxGridImportKw: 300, maxGridExportKw: 500,
  degradationCostPerKwh: 0.015, curtailmentPenaltyPerKwh: 0.01, demandChargePerKwMonth: 0,
  terminalSocTargetPct: 50, enforceNoSimultaneous: true,
};
const bess2107Big = { ...bess2107Ref, capacityKwh: 2000, maxChargeKw: 500, maxDischargeKw: 500 };
const bess9068Ref = {
  capacityKwh: 5000, maxChargeKw: 1250, maxDischargeKw: 1250, minSocPct: 15, maxSocPct: 95,
  initialSocPct: 50, roundTripEfficiencyPct: 90, maxGridImportKw: 1500, maxGridExportKw: 2500,
  degradationCostPerKwh: 0.015, curtailmentPenaltyPerKwh: 0.01, demandChargePerKwMonth: 0,
  terminalSocTargetPct: 50, enforceNoSimultaneous: true,
};

const wsC = {
  pvdaq_2107_ref_1mwh: await runDispatchScenario({ name: 'pvdaq_2107_ref_1mwh', realizedSteps: d2107In.realizedSteps, bess: bess2107Ref, strategiesPreds: d2107In.strategiesPreds, maxBoundKw: d2107In.maxBoundKw, exportCapKw: SITE_2107.exportCapKw }),
  pvdaq_2107_bess_2mwh: await runDispatchScenario({ name: 'pvdaq_2107_bess_2mwh', realizedSteps: d2107In.realizedSteps, bess: bess2107Big, strategiesPreds: d2107In.strategiesPreds, maxBoundKw: d2107In.maxBoundKw, exportCapKw: SITE_2107.exportCapKw }),
  pvdaq_9068_ref_5mwh: await runDispatchScenario({ name: 'pvdaq_9068_ref_5mwh', realizedSteps: d9068In.realizedSteps, bess: bess9068Ref, strategiesPreds: d9068In.strategiesPreds, maxBoundKw: d9068In.maxBoundKw, exportCapKw: SITE_9068.exportCapKw }),
  meanCausalAciDaylightRadiusKw: { pvdaq_2107: d2107In.meanAciRadiusKw, pvdaq_9068: d9068In.meanAciRadiusKw },
};

const elapsedSec = round2((performance.now() - t0) / 1000);
const outObj = {
  schemaVersion: '1.0.0',
  phase: '6D-Stage2F',
  generatedAt: new Date().toISOString(),
  elapsedSeconds: elapsedSec,
  projectIdentity: 'Integration of AI and IoT for Smart Renewable Energy Management',
  workstreamA_scaleInvariantDrift: { synthetic: wsASynthetic, realSites: realDriftResults },
  workstreamB_crossSiteAdaptation: wsB,
  workstreamC_dispatchReliability: wsC,
};

const outPath = path.resolve('data/benchmarks/phase6d_stage2f_results.json');
fs.writeFileSync(outPath, JSON.stringify(outObj, null, 2));

console.log(`\nDone in ${elapsedSec}s! Written ${outPath}\n`);
console.log('=== WORKSTREAM A: Real-Site Alarms (Legacy raw kW vs Scale-Invariant Deduplicated Episodes) ===');
for (const [k, v] of Object.entries(realDriftResults)) {
  const sb = v.byNormalization.standardized_baseline;
  const rm = v.byNormalization.robust_rolling_mad;
  console.log(`${k} (${v.dcCapacityKw} kW): legacyPH=${v.legacyStage2eRawKwAlarms} alarms | std_base: PH=${sb.detectors.normalized_page_hinkley.confirmedEpisodeCount}, CUSUM=${sb.detectors.tabular_cusum.confirmedEpisodeCount}, EWMA=${sb.detectors.ewma_control_chart.confirmedEpisodeCount}, SR=${sb.detectors.rolling_scale_ratio.confirmedEpisodeCount} | roll_MAD: CUSUM=${rm.detectors.tabular_cusum.confirmedEpisodeCount}, EWMA=${rm.detectors.ewma_control_chart.confirmedEpisodeCount}, SR=${rm.detectors.rolling_scale_ratio.confirmedEpisodeCount}`);
}
console.log('\n=== WORKSTREAM A: 1 / 5 / 10 MW Scale Equivalence ===');
for (const r of wsASynthetic.scaleEquivalence1_5_10MW) console.log(JSON.stringify(r));

console.log('\n=== WORKSTREAM B: Cross-Site Adaptation ===');
for (const dir of [wsB.transfer_2107_to_9068, wsB.transfer_9068_to_2107]) {
  console.log(`\n[${dir.direction}] Naive=${dir.baselineNaiveRmseKw}kW | ZeroShotDC=${dir.zeroShotDcNormalized.rmse}kW (bias=${dir.zeroShotDcNormalized.bias}, skill=${dir.zeroShotDcNormalized.skillScore}) | ZeroShotAC=${dir.zeroShotAcCeilingNormalized.rmse}kW (skill=${dir.zeroShotAcCeilingNormalized.skillScore}) | HistOnly=${dir.targetHistoryOnlyFull.rmse}kW | FullTarget=${dir.targetSiteSpecificFull.rmse}kW (skill=${dir.targetSiteSpecificFull.skillScore})`);
  for (const [b, v] of Object.entries(dir.adaptationByTargetBudget)) {
    console.log(`  ${b.padEnd(18)}: off1=${v.offset_1param.rmse} | aff2=${v.affine_2param.rmse} | PA_Ridge(L=${v.valSelectedLambda})=${v.prior_anchored_finetune.rmse} (skill=${v.prior_anchored_finetune.skillScore}) | scratch=${v.target_only_scratch?.rmse ?? 'n/a'}`);
  }
  console.log(`  Top shift drivers: ${dir.asymmetryDecomposition.topDrivers.slice(0, 4).map((d) => `${d.name}(z=${d.zShiftTestVsSourceTrain}, w=${d.sourceWeight}, dB=${d.meanPredShiftContrib})`).join(', ')}`);
}

console.log('\n=== WORKSTREAM C: Dispatch Reliability (Holm-Bonferroni across 6 strategies per scenario) ===');
for (const [sc, res] of Object.entries(wsC)) {
  if (!res.strategies) continue;
  console.log(`\n[${sc}] ${res.fromUtc} -> ${res.toUtc} (${res.hours}h, oracle=$${res.oracleNetValueUsd})`);
  for (const [sid, sv] of Object.entries(res.strategies)) {
    const st = res.statsVsNaive[sid];
    const txt = st ? `dN=$${st.totalDeltaUsd} wx_p=${st.wx.pValueTwoSided}(adj=${st.wxHolmAdjP},sig=${st.wxRejectHolm05}) L7=[${st.bootL7Circ.ci95LowUsd},${st.bootL7Circ.ci95HighUsd}]` : 'REF';
    const pk = res.diagnosticsVsNaive[sid]?.peakTariffHours;
    const pkTxt = pk ? `pkBias=${pk.predBiasKw}kW pkSkill=${pk.rmseSkillVsNaive}` : '';
    console.log(`  ${sid.padEnd(32)}: net=$${sv.netValueUsd} regret=$${sv.regretVsOracleUsd} viol=${sv.violations} | ${txt} ${pkTxt}`);
  }
}
