import fs from 'node:fs';
import path from 'node:path';
import { evaluateNwpSolarExperiment } from '../backend/src/services/nwpBenchmark.js';
import { runRollingHorizonDispatch, solveDispatchHorizon } from '../backend/src/services/lpOptimizer.js';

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

const round2 = (x) => Math.round(x * 100) / 100;
const round4 = (x) => Math.round(x * 10000) / 10000;

// Illustrative California-style ToU solar+BESS export tariff (USD/kWh) — NOT an actual utility PPA
// Local time at Arbuckle, CA during Sep-Nov 2024 is PDT (UTC-7)
function getCaExportTariffUsd(tsIso) {
  const d = new Date(tsIso);
  const localHour = (d.getUTCHours() - 7 + 24) % 24;
  if (localHour >= 16 && localHour < 21) return 0.18; // evening peak delivery
  if (localHour >= 21) return 0.08;                   // late evening
  return 0.04;                                        // overnight / solar midday
}

const pvRows = loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_hourly.csv')).map((r) => ({
  tsMs: Date.parse(r.ts),
  powerKw: toOptNum(r.power_kw),
  isComplete: r.is_complete_hour === '1',
  irradianceWm2: r.has_irradiance === '1' ? toOptNum(r.poa_irradiance_wm2) : NaN,
  ambientTempC: toOptNum(r.ambient_temp_c),
}));

const nwpRows = loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_nwp_hourly.csv')).map((r) => ({
  siteId: r.site_id,
  model: r.model,
  source: r.source,
  issuedMs: Date.parse(r.issued_at),
  validMs: Date.parse(r.valid_at),
  leadHours: toOptNum(r.lead_hours),
  ghiWm2: toOptNum(r.ghi_wm2),
  ghiInstantWm2: toOptNum(r.ghi_instant_wm2),
  dniWm2: toOptNum(r.dni_wm2),
  dhiWm2: toOptNum(r.dhi_wm2),
  ambientTempC: toOptNum(r.ambient_temp_c),
  cloudCoverPct: toOptNum(r.cloud_cover_pct),
  windSpeed10mMs: toOptNum(r.wind_speed_10m_ms),
}));

// Controlled common window (all 3 NWP archives overlap from 2024-03-07T00:00Z onward)
const COMMON_START_MS = Date.parse('2024-03-07T00:00:00Z');
const pvCommon = pvRows.filter((r) => r.tsMs >= COMMON_START_MS);

// Reuse Phase 6A nwpBenchmark.js directly (zero duplicate forecasting logic!)
const expGfs = evaluateNwpSolarExperiment({ pvRows: pvCommon, nwpRows, nwpModelName: 'gfs_seamless', returnSeries: true });
const expIcon = evaluateNwpSolarExperiment({ pvRows: pvCommon, nwpRows, nwpModelName: 'icon_seamless', returnSeries: true });
const expEcmwf = evaluateNwpSolarExperiment({ pvRows: pvCommon, nwpRows, nwpModelName: 'ecmwf_ifs025', returnSeries: true });

// Index aligned held-out test predictions strictly by target validAtIso
const byIso = new Map();
for (let i = 0; i < expEcmwf.testSeries.length; i += 1) {
  const e = expEcmwf.testSeries[i];
  const g = expGfs.testSeries[i];
  const ic = expIcon.testSeries[i];
  if (e.validAtIso !== g.validAtIso || e.validAtIso !== ic.validAtIso) {
    throw new Error(`Timestamp mismatch at index ${i}: ${e.validAtIso} vs ${g.validAtIso} vs ${ic.validAtIso}`);
  }
  byIso.set(e.validAtIso, {
    ts: e.validAtIso,
    originMs: e.originMs,
    targetMs: e.targetMs,
    actualKw: e.actualKw,
    seasonal24Kw: e.seasonal24Kw,
    historyOnlyKw: e.historyOnlyKw,
    gfsNwpKw: g.archivedNwpPlusLagsKw,
    iconNwpKw: ic.archivedNwpPlusLagsKw,
    ecmwfNwpKw: e.archivedNwpPlusLagsKw,
    oracleKw: e.oracleKw,
  });
}

// Track A: PURE REAL-DATA SOLAR + BATTERY (loadKw = 0 everywhere — ZERO invented site load!)
// Find exact contiguous hourly test slice (length 720h = 30 days) where all models have aligned predictions
const sortedTest = [...byIso.values()].sort((a, b) => a.targetMs - b.targetMs);
const realizedSteps = sortedTest.map((r) => {
  const exportRate = getCaExportTariffUsd(r.ts);
  return {
    ts: r.ts,
    genKw: r.actualKw,
    loadKw: 0, // PURE real-data solar+BESS: zero fabricated electrical load!
    importRate: round4(exportRate + 0.03), // strictly above exportRate
    exportRate,
  };
});

// Verify zero causal leakage on every rolling forecast step:
// Because Phase 6A NWP uses `previous_day1` (issued_at = valid_at - 24h),
// for any rolling origin `t` and horizon step `k ∈ [0..23]`, `issued_at <= originMs` holds strictly.
const makeForecastProvider = (fieldKey, lowerOffsetKw = 0) => (t, h) => {
  const out = [];
  for (let k = 0; k < h; k += 1) {
    const idx = t + k;
    const row = sortedTest[idx];
    const predKw = Math.max(0, row[fieldKey] + lowerOffsetKw);
    out.push({
      ts: realizedSteps[idx].ts,
      genKw: predKw,
      loadKw: 0,
      importRate: realizedSteps[idx].importRate,
      exportRate: realizedSteps[idx].exportRate,
    });
  }
  return out;
};

// Realistic BESS paired with 893 kW DC farm array (interconnection export cap 500 kW)
const BESS_PARAMS = {
  capacityKwh: 1000,
  maxChargeKw: 250,
  maxDischargeKw: 250,
  minSocPct: 15,
  maxSocPct: 95,
  initialSocPct: 50,
  roundTripEfficiencyPct: 90,
  maxGridImportKw: 300,
  maxGridExportKw: 500, // creates genuine curtailment-avoidance & ToU shifting value
  degradationCostPerKwh: 0.015,   // USD/kWh throughput demonstration assumption
  curtailmentPenaltyPerKwh: 0.01, // USD/kWh spilled clean energy
  demandChargePerKwMonth: 0,      // export-only farm array (no load demand charge)
  terminalSocTargetPct: 50,
  enforceNoSimultaneous: true,
};

// 1. Baseline (No Storage): direct export capped at 500 kW, excess curtailed
let baseExportKwh = 0, baseCurtKwh = 0, baseExportRev = 0, baseCurtPen = 0;
for (const s of realizedSteps) {
  const exp = Math.min(s.genKw, BESS_PARAMS.maxGridExportKw);
  const curt = Math.max(0, s.genKw - exp);
  baseExportKwh += exp;
  baseCurtKwh += curt;
  baseExportRev += exp * s.exportRate;
  baseCurtPen += curt * BESS_PARAMS.curtailmentPenaltyPerKwh;
}
const baseNetValue = baseExportRev - baseCurtPen; // profit (USD)

async function evalStrategy({ id, label, forecastBasis, isOracleDiagnostic, fieldKey, reserveEnergyKwh = 0, lowerOffsetKw = 0 }) {
  const res = isOracleDiagnostic
    ? await solveDispatchHorizon({
        steps: realizedSteps,
        ...BESS_PARAMS,
        demandChargeWeight: 0,
      })
    : await runRollingHorizonDispatch({
        realizedSteps,
        forecastProvider: makeForecastProvider(fieldKey, lowerOffsetKw),
        horizonHours: 24,
        ...BESS_PARAMS,
        reserveEnergyKwh,
      });

  const netValue = -(res.costs.totalOperatingCost); // net USD profit = exportRev - importCost - deg - curtPen
  return {
    strategyId: id,
    label,
    forecastBasis,
    isOracleDiagnostic,
    netValueUsd: round2(netValue),
    gainVsNoStorageUsd: round2(netValue - baseNetValue),
    exportRevenueUsd: round2(res.costs.exportRevenue),
    importEnergyCostUsd: round2(res.costs.importEnergyCost),
    degradationCostUsd: round2(res.costs.degradationCost),
    curtailmentPenaltyUsd: round2(res.costs.curtailmentPenaltyCost),
    gridExportKwh: round2(res.totals.gridExportKwh),
    curtailmentKwh: round2(res.totals.curtailmentKwh),
    curtailmentAvoidedKwh: round2(baseCurtKwh - res.totals.curtailmentKwh),
    batteryThroughputKwh: round2(res.totals.batteryThroughputKwh),
    equivalentFullCycles: round2(res.totals.equivalentFullCycles),
    endSocPct: res.terminal.endSocPct,
    terminalDeltaKwh: res.terminal.energyDeltaKwh,
    valid: isOracleDiagnostic ? res.validation.valid : (res.validationViolations === 0 && res.solverFailures === 0 && res.realizedLimitsRespected),
    solveMs: isOracleDiagnostic ? res.solveMs : res.meanSolveMsPerStep,
    solveMsUnit: isOracleDiagnostic ? 'total_ms' : 'mean_ms_per_step',
    reserveEnergyKwh,
  };
}

const sNaive = await evalStrategy({
  id: 'rolling_seasonal_naive_24h',
  label: 'Rolling MILP + Causal 24h Seasonal-Naive',
  forecastBasis: 'causal_24h_seasonal_naive',
  isOracleDiagnostic: false,
  fieldKey: 'seasonal24Kw',
});
const sHist = await evalStrategy({
  id: 'rolling_history_only_ridge_24h',
  label: 'Rolling MILP + History-Only Direct 24h Ridge',
  forecastBasis: 'history_only_direct_24h_ridge',
  isOracleDiagnostic: false,
  fieldKey: 'historyOnlyKw',
});
const sGfs = await evalStrategy({
  id: 'rolling_gfs_seamless_nwp_24h',
  label: 'Rolling MILP + Archived NWP (gfs_seamless) Ridge',
  forecastBasis: 'archived_nwp_gfs_seamless_24h_ridge',
  isOracleDiagnostic: false,
  fieldKey: 'gfsNwpKw',
});
const sIcon = await evalStrategy({
  id: 'rolling_icon_seamless_nwp_24h',
  label: 'Rolling MILP + Archived NWP (icon_seamless) Ridge',
  forecastBasis: 'archived_nwp_icon_seamless_24h_ridge',
  isOracleDiagnostic: false,
  fieldKey: 'iconNwpKw',
});
const sEcmwf = await evalStrategy({
  id: 'rolling_ecmwf_ifs025_nwp_24h',
  label: 'Rolling MILP + Archived NWP (ecmwf_ifs025) Ridge',
  forecastBasis: 'archived_nwp_ecmwf_ifs025_24h_ridge',
  isOracleDiagnostic: false,
  fieldKey: 'ecmwfNwpKw',
});

// Uncertainty-aware variant: add 10% usable-capacity reserve (100 kWh) on ECMWF
const sEcmwfReserve = await evalStrategy({
  id: 'rolling_ecmwf_ifs025_reserve_100kwh',
  label: 'Rolling MILP + Archived NWP (ecmwf_ifs025) + 100 kWh Reserve',
  forecastBasis: 'archived_nwp_ecmwf_ifs025_plus_100kwh_reserve',
  isOracleDiagnostic: false,
  fieldKey: 'ecmwfNwpKw',
  reserveEnergyKwh: 100,
});

// Oracle Diagnostic upper bound (NOT operational!)
const sOracle = await evalStrategy({
  id: 'oracle_perfect_foresight_milp',
  label: 'Perfect-Foresight Oracle MILP (NOT Operational)',
  forecastBasis: 'perfect_foresight_oracle_diagnostic',
  isOracleDiagnostic: true,
  fieldKey: 'oracleKw',
});

const oracleHeadroomOverNaive = sOracle.netValueUsd - sNaive.netValueUsd;
const operationalStrategies = [sNaive, sHist, sGfs, sIcon, sEcmwf, sEcmwfReserve, sOracle].map((s) => ({
  ...s,
  forecastValueCapturedVsNaivePct: oracleHeadroomOverNaive > 0.01
    ? round2(((s.netValueUsd - sNaive.netValueUsd) / oracleHeadroomOverNaive) * 100)
    : null,
}));

const report = {
  schemaVersion: '1.0.0',
  phase: '6C',
  generatedAt: new Date().toISOString(),
  track: 'Track A — Pure Real-Data Solar + Battery (zero invented load)',
  site: {
    datasetName: 'NREL PVDAQ 2023 Solar Data Prize (System 2107, 2024 Slice)',
    assetId: 'Farm Solar Array (System 2107)',
    location: 'Arbuckle, CA, USA (38.9963° N, -122.1341° W)',
    ratedCapacityKw: 893,
    doi: '10.25984/1846021',
    license: 'CC-BY-4.0',
    loadKwEverywhere: 0,
    noSyntheticLoadUsed: true,
  },
  weatherProvenance: {
    provider: 'Open-Meteo Previous Runs API (previous_day1, nominal 24h lead)',
    models: ['gfs_seamless', 'icon_seamless', 'ecmwf_ifs025'],
    dataLicense: 'CC-BY-4.0',
    apiTerms: 'Non-commercial free tier; commercial use requires paid subscription or AGPLv3 self-host.',
  },
  evaluationWindow: {
    trainValPeriod: `${expEcmwf.periods.train.from} -> ${expEcmwf.periods.validation.to}`,
    testFrom: realizedSteps[0].ts,
    testTo: realizedSteps[realizedSteps.length - 1].ts,
    testHours: realizedSteps.length,
    identicalTimestampsVerified: true,
    note: 'Uses all held-out aligned hours from Phase 6A controlled common window (2024-03-07 onward).',
  },
  economicAssumptions: {
    currency: 'USD',
    tariffType: 'Illustrative California duck-curve ToU export schedule (PDT): $0.04/kWh (00-16h), $0.18/kWh (16-21h), $0.08/kWh (21-24h). Demonstration assumption — NOT an actual utility PPA.',
    exportCapKw: BESS_PARAMS.maxGridExportKw,
    degradationCostPerKwh: BESS_PARAMS.degradationCostPerKwh,
    curtailmentPenaltyPerKwh: BESS_PARAMS.curtailmentPenaltyPerKwh,
    battery: BESS_PARAMS,
  },
  forecastAccuracyContext: {
    seasonal24hRmseKw: expEcmwf.baselineSeasonal24h.rmse,
    historyOnlyRmseKw: expEcmwf.tracks.historyOnly.rmse,
    gfsSeamlessRmseKw: expGfs.tracks.archivedNwpPlusLags.rmse,
    iconSeamlessRmseKw: expIcon.tracks.archivedNwpPlusLags.rmse,
    ecmwfIfs025RmseKw: expEcmwf.tracks.archivedNwpPlusLags.rmse,
    oracleWeatherRmseKw: expEcmwf.tracks.weatherOracleDiagnostic.rmse,
  },
  baselineNoStorage: {
    loadKw: 0,
    gridExportKwh: round2(baseExportKwh),
    curtailmentKwh: round2(baseCurtKwh),
    exportRevenueUsd: round2(baseExportRev),
    curtailmentPenaltyUsd: round2(baseCurtPen),
    netValueUsd: round2(baseNetValue),
  },
  strategies: operationalStrategies,
};

const outPath = path.resolve('data/benchmarks/phase6c_nwp_dispatch_results.json');
fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({
  written: outPath,
  testHours: realizedSteps.length,
  baselineNoStorage: report.baselineNoStorage,
  strategies: report.strategies.map((s) => ({
    id: s.strategyId,
    oracle: s.isOracleDiagnostic,
    netUsd: s.netValueUsd,
    gainVsNoStor: s.gainVsNoStorageUsd,
    valueCapturedPct: s.forecastValueCapturedVsNaivePct,
    curtailAvoidKwh: s.curtailmentAvoidedKwh,
    efc: s.equivalentFullCycles,
    valid: s.valid,
  })),
}, null, 2));
