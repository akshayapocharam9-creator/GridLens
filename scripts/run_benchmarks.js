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
});

const output = {
  generatedAt: new Date().toISOString(),
  methodologyNotes: [
    'All two real-world tracks are evaluated completely independently (different sites, climates, years, and asset classes).',
    '`historyOnlyRecursive` uses ONLY data available at or before forecast origin t0 (zero future observed weather, zero intermediate test actuals).',
    '`weatherOracleDiagnostic` uses observed target-hour weather and is explicitly NOT an operational forecast.',
    '90% prediction intervals are calibrated solely from chronological validation residuals; empirical held-out test PICP% is reported honestly.',
  ],
  tracks: {
    kelmarsh_wt1_2017_wind: {
      doi: '10.5281/zenodo.16807551',
      license: 'CC-BY-4.0',
      measurementContext: 'Real 10-min turbine SCADA aggregated to hourly UTC (>=5/6 valid samples), Kelmarsh 1 (Senvion MM92, 2050 kW, UK).',
      ...kelmarshResult,
    },
    pvdaq_2107_2024_solar: {
      doi: '10.25984/1846021',
      license: 'CC-BY-4.0',
      measurementContext: 'Real 15-min revenue-grade AC meter & 5-min POA irradiance aggregated to hourly UTC (>=3/4 meter, >=6/12 POA), Farm Solar Array (893 kW DC, Arbuckle CA). Distinct from NIST Roof Array (10.18434/M3S67G).',
      ...pvdaqResult,
    },
  },
};

const outPath = path.resolve('data/benchmarks/benchmark_results.json');
fs.writeFileSync(outPath, JSON.stringify(output, null, 2));
console.log(JSON.stringify(output, null, 2));
