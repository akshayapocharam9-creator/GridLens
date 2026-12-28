/**
 * GridLens Phase 9 (Track B) — Advanced Multi-Asset Intelligence.
 *
 * Computes:
 *  1. Cross-site *research* diurnal solar-wind complementarity profile (explicitly labelled
 *     as SEPARATE physical installations — Kelmarsh UK wind + PVDAQ CA/CO solar — NEVER
 *     presented as one physical power plant!).
 *  2. Live SQLite fleet coordination intelligence (generation/load/storage self-consumption,
 *     ramp smoothing, cross-asset anomaly correlation, and operator recommendations).
 */

import { clamp, round } from './physics.js';
import { listAssets, queryTelemetry } from './telemetry.js';

function mean(arr) {
  return arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : 0;
}

function variance(arr) {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  return arr.reduce((s, x) => s + (x - m) ** 2, 0) / arr.length;
}

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 6 || n !== ys.length) return null;
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let d1 = 0;
  let d2 = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    num += dx * dy;
    d1 += dx * dx;
    d2 += dy * dy;
  }
  const den = Math.sqrt(d1 * d2);
  return den > 1e-12 ? round(num / den, 4) : null;
}

/**
 * Compute diurnal (UTC-hour-indexed 0..23) complementarity statistics between two
 * normalized capacity-factor datasets (explicitly labelled separate sites).
 */
export function computeResearchDiurnalComplementarity({ windHourly, solarHourly, windLabel, solarLabel, solarUtcOffsetH = -7 }) {
  const windByHr = Array.from({ length: 24 }, () => []);
  const solarByHr = Array.from({ length: 24 }, () => []);

  for (const w of windHourly) {
    if (!Number.isFinite(w.cf)) continue;
    const h = new Date(w.tsMs).getUTCHours();
    windByHr[h].push(clamp(w.cf, 0, 1.05));
  }
  for (const s of solarHourly) {
    if (!Number.isFinite(s.cf)) continue;
    // Align to solar site's local hour so diurnal complementarity reflects real local day/night cycle
    const h = ((new Date(s.tsMs).getUTCHours() + solarUtcOffsetH) % 24 + 24) % 24;
    solarByHr[h].push(clamp(s.cf, 0, 1.05));
  }

  const windProfile = windByHr.map((a) => round(mean(a), 4));
  const solarProfile = solarByHr.map((a) => round(mean(a), 4));
  const hybrid50 = windProfile.map((w, h) => round(0.5 * w + 0.5 * solarProfile[h], 4));

  const diurnalR = pearson(windProfile, solarProfile);
  const varSolar = variance(solarProfile);
  const varWind = variance(windProfile);
  const varHybrid = variance(hybrid50);
  const avgSingleVar = 0.5 * (varSolar + varWind);
  const smoothingPct = avgSingleVar > 1e-9 ? round((1 - varHybrid / avgSingleVar) * 100, 1) : null;

  // Fraction of night hours (solar CF < 0.02) where average wind CF >= 0.20
  let nightHours = 0;
  let windCoveredNight = 0;
  for (let h = 0; h < 24; h += 1) {
    if (solarProfile[h] < 0.02) {
      nightHours += 1;
      if (windProfile[h] >= 0.20) windCoveredNight += 1;
    }
  }

  return {
    strictlySeparateSites: true,
    note: `Illustrative diurnal profile comparison using normalized capacity factors from separate physical sites (${windLabel} vs ${solarLabel}). NOT a single co-located power plant.`,
    windLabel,
    solarLabel,
    diurnalPearsonR: diurnalR,
    complementarityIndex: diurnalR !== null ? round(clamp(1 - diurnalR, 0, 2), 3) : null,
    varianceSmoothingPct: smoothingPct,
    nightHoursWithWindCfGe20Pct: `${windCoveredNight}/${nightHours}`,
    hourlyProfile: {
      windMeanCf: windProfile,
      solarMeanCf: solarProfile,
      hybrid50_50MeanCf: hybrid50,
    },
  };
}

/**
 * Live SQLite fleet coordination, self-consumption, ramp smoothing, and cross-asset anomaly correlation.
 */
export function computeFleetCoordinationIntelligence(db, { windowHours = 168 } = {}) {
  const assets = listAssets(db);
  const byTs = new Map();
  for (const a of assets) {
    const rows = queryTelemetry(db, { assetId: a.id, limit: Math.min(720, Math.max(48, windowHours)) });
    for (const r of rows) {
      const k = r.ts.slice(0, 16);
      if (!byTs.has(k)) byTs.set(k, { ts: r.ts, gen: 0, solar: 0, wind: 0, load: 0, batt: 0, soc: null, hasGen: false, hasLoad: false, hasBatt: false, anomalyCount: 0 });
      const slot = byTs.get(k);
      const p = Number(r.power_kw);
      if (Number.isFinite(p)) {
        if (a.type === 'solar') { slot.solar += p; slot.gen += p; slot.hasGen = true; }
        else if (a.type === 'wind') { slot.wind += p; slot.gen += p; slot.hasGen = true; }
        else if (a.type === 'load') { slot.load += p; slot.hasLoad = true; }
        else if (a.type === 'battery') { slot.batt += p; slot.hasBatt = true; }
      }
      if (a.type === 'battery' && Number.isFinite(Number(r.soc_pct))) slot.soc = Number(r.soc_pct);
      const exp = Number(r.expected_power_kw);
      if (Number.isFinite(p) && Number.isFinite(exp) && exp > a.rated_capacity_kw * 0.1 && (p - exp) / exp <= -0.22) {
        slot.anomalyCount += 1;
      }
    }
  }

  const aligned = [...byTs.values()].filter((s) => s.hasGen && s.hasLoad).sort((a, b) => a.ts.localeCompare(b.ts));
  if (aligned.length < 12) {
    return { sufficientData: false, alignedSteps: aligned.length };
  }

  let totalGen = 0;
  let totalLoad = 0;
  let selfConsumed = 0;
  let multiAnomalySteps = 0;
  const genRamps = [];
  const netRamps = [];
  const battSeries = [];
  const netLoadSeries = [];

  for (let i = 0; i < aligned.length; i += 1) {
    const s = aligned[i];
    totalGen += s.gen;
    totalLoad += s.load;
    selfConsumed += Math.min(s.gen, s.load);
    if (s.anomalyCount >= 2) multiAnomalySteps += 1;
    const netNoBatt = s.load - s.gen;
    netLoadSeries.push(netNoBatt);
    if (s.hasBatt) battSeries.push(s.batt);
    if (i > 0) {
      genRamps.push(Math.abs(s.gen - aligned[i - 1].gen));
      netRamps.push(Math.abs((s.load - s.gen + s.batt) - (aligned[i - 1].load - aligned[i - 1].gen + aligned[i - 1].batt)));
    }
  }

  const selfConsumptionPct = totalGen > 1e-6 ? round((selfConsumed / totalGen) * 100, 1) : null;
  const renewableCoveragePct = totalLoad > 1e-6 ? round((selfConsumed / totalLoad) * 100, 1) : null;
  const battNetCorr = battSeries.length === aligned.length ? pearson(battSeries, netLoadSeries) : null;
  const meanGenRampKw = genRamps.length ? round(mean(genRamps), 2) : null;
  const meanNetRampKw = netRamps.length ? round(mean(netRamps), 2) : null;

  const insights = [];
  if (selfConsumptionPct !== null) {
    insights.push(`Direct renewable self-consumption is ${selfConsumptionPct}% (${renewableCoveragePct}% of load covered before storage arbitrage).`);
  }
  if (battNetCorr !== null) {
    insights.push(battNetCorr < -0.2
      ? `Battery dispatch strongly opposes net load (r=${battNetCorr}), indicating active peak-shaving coordination.`
      : `Battery-to-net-load correlation is weak (r=${battNetCorr}) — opportunity to tighten forecast-aware MILP dispatch.`);
  }
  if (multiAnomalySteps > 0) {
    insights.push(`${multiAnomalySteps} interval(s) showed simultaneous multi-asset underperformance (>22% below expected).`);
  }

  return {
    sufficientData: true,
    advisoryOnly: true,
    alignedSteps: aligned.length,
    coordination: {
      selfConsumptionPct,
      renewableCoveragePct,
      batteryVsNetLoadCorr: battNetCorr,
      meanGenRampKw,
      meanNetRampKw,
      multiAssetAnomalySteps: multiAnomalySteps,
    },
    insights,
    generatedAt: new Date().toISOString(),
  };
}
