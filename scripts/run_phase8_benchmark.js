/**
 * GridLens Phase 8 — Reproducible Multi-Horizon Wind+Solar Forecasting (Ridge vs GBR vs Ensemble)
 * & Real-World Kelmarsh SCADA Predictive Maintenance Benchmark.
 *
 * Strictly preserves all Phase 5–7D benchmark artifacts byte-for-byte.
 * Uses purged chronological train/val/test splits (24h boundary purge) and zero future oracle features.
 * Output: data/benchmarks/phase8_forecast_pdm_results.json
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clamp, round } from '../backend/src/services/physics.js';
import { computeSolarPosition } from '../backend/src/services/solarPhysics.js';
import {
  evaluatePredictionsWithIntervals,
  fitConformalHalfWidth,
  fitMultiModelHorizonSuite,
} from '../backend/src/services/advancedForecasting.js';
import { analyzeWindScadaHealth } from '../backend/src/services/predictiveMaintenance.js';
import { holmBonferroni, wilcoxonSignedRank } from './lib/stage2c_r1_stats_lib.js';

const HOUR_MS = 3_600_000;
const HORIZONS = [1, 6, 24];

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

function dailySqErrDeltas(tsMs, actual, pred, naive, maxBound) {
  const byDay = new Map();
  for (let i = 0; i < actual.length; i += 1) {
    const day = new Date(tsMs[i]).toISOString().slice(0, 10);
    const ep = clamp(pred[i], 0, maxBound) - actual[i];
    const en = clamp(naive[i], 0, maxBound) - actual[i];
    byDay.set(day, (byDay.get(day) || 0) + (en * en - ep * ep)); // >0 => pred BETTER than naive
  }
  return [...byDay.values()];
}

function buildWindBenchmark() {
  const ratedKw = 2050.0;
  const raw = loadCsv('data/benchmarks/kelmarsh_wt1_2017_hourly.csv').map((r) => ({
    ts: r.ts,
    ms: Date.parse(r.ts),
    powerKw: toNum(r.power_kw),
    windMs: toNum(r.wind_speed_ms),
    densityWindMs: toNum(r.density_adj_wind_ms),
    ambientTempC: toNum(r.ambient_temp_c),
    nacelleTempC: toNum(r.nacelle_temp_c),
    pitchDeg: toNum(r.pitch_deg),
    rotorRpm: toNum(r.rotor_rpm),
    isComplete: r.is_complete_hour === '1',
    isStopHour: r.is_stop_hour === '1',
    stopEvents: Number(r.stop_events || 0),
  }));
  const byMs = new Map(raw.map((r) => [r.ms, r]));

  const scadaHealth = analyzeWindScadaHealth(raw, { ratedPowerKw: ratedKw, trainRatio: 0.5 });

  const horizonsOut = {};
  for (const h of HORIZONS) {
    // Strictly causal origin features at timestamp `oMs`, predicting `oMs + h * HOUR_MS`
    const samples = [];
    for (const r of raw) {
      const oMs = r.ms;
      const t = byMs.get(oMs + h * HOUR_MS);
      const l1 = byMs.get(oMs - HOUR_MS);
      const l3 = byMs.get(oMs - 3 * HOUR_MS);
      const l24 = byMs.get(oMs - 24 * HOUR_MS);
      const naive24 = byMs.get(oMs + h * HOUR_MS - 24 * HOUR_MS); // strictly <= oMs when h <= 24!
      if (!r.isComplete || !t?.isComplete || !l1?.isComplete || !l3?.isComplete || !l24?.isComplete || !naive24?.isComplete) continue;
      if (![r.powerKw, r.windMs, r.ambientTempC, t.powerKw, l1.powerKw, l3.powerKw, l24.powerKw, naive24.powerKw].every(Number.isFinite)) continue;
      assert.ok(oMs + h * HOUR_MS - 24 * HOUR_MS <= oMs);
      const p0 = Math.max(0, r.powerKw);
      const dw = Number.isFinite(r.densityWindMs) ? r.densityWindMs : r.windMs;
      samples.push({
        targetMs: oMs + h * HOUR_MS,
        originMs: oMs,
        y: Math.max(0, t.powerKw),
        persistence: p0,
        naive24: Math.max(0, naive24.powerKw),
        feat: [
          p0, Math.max(0, l1.powerKw), Math.max(0, l3.powerKw), Math.max(0, l24.powerKw),
          r.windMs, dw, r.windMs ** 2, r.ambientTempC,
          p0 - Math.max(0, l1.powerKw), p0 - Math.max(0, l3.powerKw),
          ...calFeat(oMs + h * HOUR_MS),
        ],
      });
    }

    // Purged chronological 60/20/20 split (24h boundary purge so zero target overlaps!)
    const n = samples.length;
    const trEndMs = samples[Math.floor(n * 0.60)].targetMs;
    const vaStartMs = trEndMs + 24 * HOUR_MS;
    const vaEndMs = samples[Math.floor(n * 0.80)].targetMs;
    const teStartMs = vaEndMs + 24 * HOUR_MS;

    const train = samples.filter((s) => s.targetMs <= trEndMs);
    const val = samples.filter((s) => s.originMs >= vaStartMs && s.targetMs <= vaEndMs);
    const test = samples.filter((s) => s.originMs >= teStartMs);
    assert.ok(train.length > 200 && val.length > 100 && test.length > 100);

    const suite = fitMultiModelHorizonSuite(
      train.map((s) => s.feat), train.map((s) => s.y),
      val.map((s) => s.feat), val.map((s) => s.y),
      { lambda: 2.0, gbrTrees: 40 }
    );

    const valY = val.map((s) => s.y);
    const teY = test.map((s) => s.y);
    const teMs = test.map((s) => s.targetMs);
    const tePers = test.map((s) => s.persistence);
    const teNaive = test.map((s) => s.naive24);
    const teRidge = test.map((s) => suite.ridge.predict(s.feat));
    const teGbr = test.map((s) => suite.gbr.predict(s.feat));
    const teEns = teGbr.map((g, i) => suite.wGbr * g + (1 - suite.wGbr) * teRidge[i]);

    const valRidge = val.map((s) => suite.ridge.predict(s.feat));
    const valGbr = val.map((s) => suite.gbr.predict(s.feat));
    const valEns = valGbr.map((g, i) => suite.wGbr * g + (1 - suite.wGbr) * valRidge[i]);

    const hwPers = fitConformalHalfWidth(valY, val.map((s) => s.persistence));
    const hwNaive = fitConformalHalfWidth(valY, val.map((s) => s.naive24));
    const hwRidge = fitConformalHalfWidth(valY, valRidge);
    const hwGbr = fitConformalHalfWidth(valY, valGbr);
    const hwEns = fitConformalHalfWidth(valY, valEns);

    const naiveM = evaluatePredictionsWithIntervals(teY, teNaive, 1, hwNaive, 0, ratedKw * 1.05);
    const baseRmse = naiveM.rmseKw;
    const models = {
      seasonal_naive_24h: { ...naiveM, skillVsNaive: 0 },
      persistence_h: evaluatePredictionsWithIntervals(teY, tePers, baseRmse, hwPers, 0, ratedKw * 1.05),
      ridge_direct: evaluatePredictionsWithIntervals(teY, teRidge, baseRmse, hwRidge, 0, ratedKw * 1.05),
      gbr_direct: evaluatePredictionsWithIntervals(teY, teGbr, baseRmse, hwGbr, 0, ratedKw * 1.05),
      ensemble_ridge_gbr: evaluatePredictionsWithIntervals(teY, teEns, baseRmse, hwEns, 0, ratedKw * 1.05),
    };

    const rawW = [
      { id: 'ridge_direct', wx: wilcoxonSignedRank(dailySqErrDeltas(teMs, teY, teRidge, teNaive, ratedKw * 1.05), { zeroTolerance: 1 }) },
      { id: 'gbr_direct', wx: wilcoxonSignedRank(dailySqErrDeltas(teMs, teY, teGbr, teNaive, ratedKw * 1.05), { zeroTolerance: 1 }) },
      { id: 'ensemble_ridge_gbr', wx: wilcoxonSignedRank(dailySqErrDeltas(teMs, teY, teEns, teNaive, ratedKw * 1.05), { zeroTolerance: 1 }) },
    ];
    const holm = holmBonferroni(rawW.map((x) => ({ id: x.id, rawP: x.wx.pValueTwoSided })));
    const stats = Object.fromEntries(rawW.map((x, i) => [x.id, { wxP: x.wx.pValueTwoSided, holmAdjP: holm[i].adjustedP, rejectAt05: holm[i].rejectAtAlpha05 }]));

    horizonsOut[`${h}h`] = {
      horizonHours: h,
      trainSamples: train.length,
      valSamples: val.length,
      testSamples: test.length,
      valTunedGbrWeight: suite.wGbr,
      baselineNaiveRmseKw: baseRmse,
      models,
      statsVsNaiveDailySe: stats,
    };
  }

  return {
    siteId: 'kelmarsh_wt1_2017',
    doi: '10.5281/zenodo.16807551',
    ratedCapacityKw: ratedKw,
    horizons: horizonsOut,
    scadaPredictiveMaintenance: scadaHealth,
  };
}

function buildSolarBenchmark() {
  const site = { lat: 38.996306, lon: -122.134111, dcKw: 893.0, acKw: 704.8 };
  const pv = new Map();
  for (const r of loadCsv('data/benchmarks/pvdaq_2107_2024_hourly.csv')) {
    pv.set(Date.parse(r.ts), { powerKw: toNum(r.power_kw), ok: r.is_complete_hour === '1' });
  }
  const nwp = new Map();
  for (const r of loadCsv('data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv')) {
    if (r.model !== 'gfs_seamless') continue;
    nwp.set(Date.parse(r.valid_at), {
      issuedMs: Date.parse(r.issued_at), ghi: toNum(r.ghi_instant_wm2),
      temp: toNum(r.ambient_temp_c), cloud: toNum(r.cloud_cover_pct), wind: toNum(r.wind_speed_10m_ms),
    });
  }
  for (const r of loadCsv('data/benchmarks/pvdaq_2107_2024_nwp_phase6d_instant.csv')) {
    if (r.model !== 'gfs_seamless') continue;
    const c = nwp.get(Date.parse(r.valid_at));
    if (c) { c.dni = toNum(r.dni_instant_wm2); c.dhi = toNum(r.dhi_instant_wm2); }
  }

  const horizonsOut = {};
  for (const h of HORIZONS) {
    const samples = [];
    for (const [tMs, t] of pv.entries()) {
      const oMs = tMs - h * HOUR_MS;
      const o = pv.get(oMs);
      const n24 = pv.get(tMs - 24 * HOUR_MS);
      const n168 = pv.get(tMs - 168 * HOUR_MS);
      const nf = nwp.get(tMs);
      if (!t?.ok || !o?.ok || !n24?.ok || !n168?.ok || !nf) continue;
      if (![t.powerKw, o.powerKw, n24.powerKw, n168.powerKw, nf.ghi, nf.dni, nf.dhi, nf.temp, nf.cloud, nf.wind].every(Number.isFinite)) continue;
      if (nf.issuedMs > oMs) continue; // strictly causal NWP issued <= originMs!
      const sp = computeSolarPosition(tMs, site.lat, site.lon);
      samples.push({
        targetMs: tMs,
        originMs: oMs,
        elevDeg: sp.elevationDeg,
        y: Math.max(0, t.powerKw),
        persistence: Math.max(0, o.powerKw),
        naive24: Math.max(0, n24.powerKw),
        feat: [
          nf.ghi / 1000, nf.dni / 1000, nf.dhi / 1000,
          nf.temp / 40, nf.cloud / 100, nf.wind / 10,
          Math.max(0, Math.sin(sp.elevationDeg * Math.PI / 180)),
          Math.max(0, n24.powerKw) / site.dcKw, Math.max(0, n168.powerKw) / site.dcKw,
          ...calFeat(tMs),
        ],
      });
    }
    samples.sort((a, b) => a.targetMs - b.targetMs);
    const pre = samples.filter((s) => s.targetMs < Date.parse('2024-09-15T05:00:00Z'));
    const trCut = pre[Math.floor(pre.length * 0.75)].targetMs;
    const train = pre.filter((s) => s.targetMs <= trCut);
    const val = pre.filter((s) => s.originMs >= trCut + 24 * HOUR_MS);
    const test = samples.filter((s) => s.originMs >= Date.parse('2024-09-15T05:00:00Z'));
    assert.ok(train.length > 200 && val.length > 100 && test.length > 100);

    const suite = fitMultiModelHorizonSuite(
      train.map((s) => s.feat), train.map((s) => s.y),
      val.map((s) => s.feat), val.map((s) => s.y),
      { lambda: 1.5, gbrTrees: 40 }
    );
    const nightClamp = (p, elev) => (elev < -0.5 ? 0 : clamp(p, 0, site.acKw));

    const valY = val.map((s) => s.y);
    const teY = test.map((s) => s.y);
    const teMs = test.map((s) => s.targetMs);
    const teNaive = test.map((s) => s.naive24);
    const tePers = test.map((s) => s.persistence);
    const teRidge = test.map((s) => nightClamp(suite.ridge.predict(s.feat), s.elevDeg));
    const teGbr = test.map((s) => nightClamp(suite.gbr.predict(s.feat), s.elevDeg));
    const teEns = teGbr.map((g, i) => nightClamp(suite.wGbr * g + (1 - suite.wGbr) * teRidge[i], test[i].elevDeg));

    const valRidge = val.map((s) => nightClamp(suite.ridge.predict(s.feat), s.elevDeg));
    const valGbr = val.map((s) => nightClamp(suite.gbr.predict(s.feat), s.elevDeg));
    const valEns = valGbr.map((g, i) => nightClamp(suite.wGbr * g + (1 - suite.wGbr) * valRidge[i], val[i].elevDeg));

    const naiveM = evaluatePredictionsWithIntervals(teY, teNaive, 1, fitConformalHalfWidth(valY, val.map((s) => s.naive24)), 0, site.acKw);
    const baseRmse = naiveM.rmseKw;
    const models = {
      seasonal_naive_24h: { ...naiveM, skillVsNaive: 0 },
      persistence_h: evaluatePredictionsWithIntervals(teY, tePers, baseRmse, fitConformalHalfWidth(valY, val.map((s) => s.persistence)), 0, site.acKw),
      ridge_direct: evaluatePredictionsWithIntervals(teY, teRidge, baseRmse, fitConformalHalfWidth(valY, valRidge), 0, site.acKw),
      gbr_direct: evaluatePredictionsWithIntervals(teY, teGbr, baseRmse, fitConformalHalfWidth(valY, valGbr), 0, site.acKw),
      ensemble_ridge_gbr: evaluatePredictionsWithIntervals(teY, teEns, baseRmse, fitConformalHalfWidth(valY, valEns), 0, site.acKw),
    };

    const rawW = [
      { id: 'ridge_direct', wx: wilcoxonSignedRank(dailySqErrDeltas(teMs, teY, teRidge, teNaive, site.acKw), { zeroTolerance: 1 }) },
      { id: 'gbr_direct', wx: wilcoxonSignedRank(dailySqErrDeltas(teMs, teY, teGbr, teNaive, site.acKw), { zeroTolerance: 1 }) },
      { id: 'ensemble_ridge_gbr', wx: wilcoxonSignedRank(dailySqErrDeltas(teMs, teY, teEns, teNaive, site.acKw), { zeroTolerance: 1 }) },
    ];
    const holm = holmBonferroni(rawW.map((x) => ({ id: x.id, rawP: x.wx.pValueTwoSided })));
    const stats = Object.fromEntries(rawW.map((x, i) => [x.id, { wxP: x.wx.pValueTwoSided, holmAdjP: holm[i].adjustedP, rejectAt05: holm[i].rejectAtAlpha05 }]));

    horizonsOut[`${h}h`] = {
      horizonHours: h,
      trainSamples: train.length,
      valSamples: val.length,
      testSamples: test.length,
      valTunedGbrWeight: suite.wGbr,
      baselineNaiveRmseKw: baseRmse,
      models,
      statsVsNaiveDailySe: stats,
    };
  }

  return {
    siteId: 'pvdaq_2107',
    doi: '10.25984/1846021',
    dcCapacityKw: site.dcKw,
    acCapacityKw: site.acKw,
    nwpModel: 'gfs_seamless (previous_day1 causal)',
    horizons: horizonsOut,
  };
}

const t0 = performance.now();
console.log('=== GridLens Phase 8 — Multi-Horizon Wind+Solar GBR/Ensemble & Kelmarsh PdM Benchmark ===');
const wind = buildWindBenchmark();
const solar = buildSolarBenchmark();
const elapsed = round((performance.now() - t0) / 1000, 2);

const out = {
  schemaVersion: '1.0.0',
  phase: '8-AdvancedForecast-PdM',
  generatedAt: new Date().toISOString(),
  elapsedSeconds: elapsed,
  projectIdentity: 'Integration of AI and IoT for Smart Renewable Energy Management',
  rawDataExposed: false,
  autoPromoted: false,
  wind,
  solar,
};

const outPath = path.resolve('data/benchmarks/phase8_forecast_pdm_results.json');
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));

console.log(`\nDone in ${elapsed}s -> ${outPath}`);
for (const [label, b] of [['WIND (Kelmarsh WT1 2017)', wind], ['SOLAR (PVDAQ 2107 GFS)', solar]]) {
  console.log(`\n=== ${label} ===`);
  for (const [hk, hv] of Object.entries(b.horizons)) {
    console.log(`  Horizon ${hk} (tr=${hv.trainSamples}, va=${hv.valSamples}, te=${hv.testSamples}, wGBR=${hv.valTunedGbrWeight}):`);
    for (const [mid, mv] of Object.entries(hv.models)) {
      const st = hv.statsVsNaiveDailySe[mid];
      const sig = st ? ` adjP=${st.holmAdjP}${st.rejectAt05 ? '★' : ''}` : '';
      console.log(`    ${mid.padEnd(20)}: RMSE=${mv.rmseKw}kW MAE=${mv.maeKw}kW skill=${mv.skillVsNaive} PICP90=${mv.picp90Pct}% W=${mv.meanWidthKw}kW${sig}`);
    }
  }
}
console.log('\n=== KELMARSH SCADA PREDICTIVE MAINTENANCE (Real Stop-Event Alignment) ===');
console.log(JSON.stringify({
  evalSamples: wind.scadaPredictiveMaintenance.evalSamples,
  anomalyCounts: wind.scadaPredictiveMaintenance.anomalyCounts,
  stopEventAlignment: wind.scadaPredictiveMaintenance.stopEventAlignment,
  residualTrend: wind.scadaPredictiveMaintenance.residualDegradationTrend,
  nacelleThermalTrend: wind.scadaPredictiveMaintenance.nacelleThermalTrend,
}, null, 2));
