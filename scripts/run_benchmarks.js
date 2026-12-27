import fs from 'node:fs';
import path from 'node:path';
import { evaluateRealDatasetBenchmark } from '../backend/src/services/benchmarkForecast.js';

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

// 1. Kelmarsh Turbine 1 (2017) — Wind Asset-Level Benchmark (CC-BY-4.0, 10.5281/zenodo.16807551)
const kelmarshRows = loadSimpleCsv(path.resolve('data/benchmarks/kelmarsh_wt1_2017_hourly.csv')).map((r) => ({
  tsMs: Date.parse(r.ts),
  powerKw: toOptNum(r.power_kw),
  isComplete: r.is_complete_hour === '1',
  isStopHour: r.is_stop_hour === '1',
  windSpeedMs: toOptNum(r.wind_speed_ms),
  ambientTempC: toOptNum(r.ambient_temp_c),
}));

const kelmarshResult = evaluateRealDatasetBenchmark({
  rows: kelmarshRows,
  assetType: 'wind',
  ratedCapacityKw: 2050,
  allowNegativePower: true,
  ridgeLambda: 1.5,
  horizons: [1, 6, 24],
  excludeStopInFaultFree: true,
});

// 2. NREL PVDAQ System 2107 (2024) — Solar Asset-Level Benchmark (CC-BY-4.0, 10.25984/1846021)
const pvdaqRows = loadSimpleCsv(path.resolve('data/benchmarks/pvdaq_2107_2024_hourly.csv')).map((r) => ({
  tsMs: Date.parse(r.ts),
  powerKw: toOptNum(r.power_kw),
  isComplete: r.is_complete_hour === '1',
  isStopHour: false,
  irradianceWm2: r.has_irradiance === '1' ? toOptNum(r.poa_irradiance_wm2) : NaN,
  ambientTempC: toOptNum(r.ambient_temp_c),
}));

const pvdaqResult = evaluateRealDatasetBenchmark({
  rows: pvdaqRows,
  assetType: 'solar',
  ratedCapacityKw: 893,
  allowNegativePower: false,
  ridgeLambda: 1.5,
  horizons: [1, 6, 24],
  excludeStopInFaultFree: false,
  siteCoords: { latitude: 38.996306, longitude: -122.134111 },
  applySolarNightClamp: true,
  solarNightThresholdDeg: -2.0,
});

const output = {
  generatedAt: new Date().toISOString(),
  schemaVersion: '2.0.0',
  methodologyNotes: [
    'Both real-world tracks are evaluated strictly independently (different sites, climates, years, and asset classes).',
    'Chronological splits are purged: validation targets never cross into the test period and test origins start strictly after validation end.',
    'Both Direct Multi-Step Ridge (independent model per horizon) and Recursive Ridge (1-step rolled forward) are reported separately against identical horizon-matched baselines.',
    'Nominal 90% intervals are calibrated solely on validation residuals (comparing full-validation asymmetric quantiles, full-validation split conformal, and recent-30-day validation split conformal). Measured held-out PICP% is reported honestly.',
    'Solar applies deterministic astronomical solar-elevation night clamping (elevation < -2 deg -> 0 kW, zero weather data). Clear-sky harmonic expansion was intentionally excluded from 6h/24h due to Phase 5 ablation showing degraded autumn PICP.',
    '`weatherOracleDiagnostic` uses observed target-hour weather and is explicitly NOT an operational forecast.',
  ],
  tracks: {
    kelmarsh_wt1_2017_wind: {
      datasetName: 'Kelmarsh wind farm data (v4)',
      assetId: 'Kelmarsh 1 (KWF1 / SEN 93420)',
      location: 'Kelmarsh, UK (52.4006° N, -0.9471° E)',
      doi: '10.5281/zenodo.16807551',
      license: 'CC-BY-4.0',
      measurementPeriod: '2017-01-01 to 2017-12-31 (UTC, 10-min SCADA -> hourly)',
      measurementContext: 'Real 10-min turbine SCADA aggregated to hourly UTC (>=5/6 valid samples), Kelmarsh 1 (Senvion MM92, 2050 kW, UK).',
      ...kelmarshResult,
    },
    pvdaq_2107_2024_solar: {
      datasetName: 'NREL PVDAQ 2023 Solar Data Prize (System 2107)',
      assetId: 'Farm Solar Array (System 2107)',
      location: 'Arbuckle, CA, USA (38.9963° N, -122.1341° W)',
      doi: '10.25984/1846021',
      license: 'CC-BY-4.0',
      measurementPeriod: '2024-01-01 to 2024-11-01 (PST8PDT -> UTC, 15-min meter & 5-min POA -> hourly)',
      measurementContext: 'Real 15-min revenue-grade AC meter & 5-min POA irradiance aggregated to hourly UTC (>=3/4 meter, >=6/12 POA), 893 kW DC. Distinct from NIST Roof Array (10.18434/M3S67G).',
      ...pvdaqResult,
    },
  },
};

const outPath = path.resolve('data/benchmarks/benchmark_results.json');
fs.writeFileSync(outPath, JSON.stringify(output, null, 2));
console.log(JSON.stringify({ written: outPath, schemaVersion: output.schemaVersion, tracks: Object.keys(output.tracks) }, null, 2));
