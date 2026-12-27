import fs from 'node:fs';
import path from 'node:path';
import { evaluateNwpSolarExperiment } from '../backend/src/services/nwpBenchmark.js';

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

const gfsStrict = evaluateNwpSolarExperiment({
  pvRows,
  nwpRows,
  nwpModelName: 'gfs_seamless',
  radiationShiftHours: 0,
});

const iconStrict = evaluateNwpSolarExperiment({
  pvRows,
  nwpRows,
  nwpModelName: 'icon_seamless',
  radiationShiftHours: 0,
});

const ecmwfStrict = evaluateNwpSolarExperiment({
  pvRows,
  nwpRows,
  nwpModelName: 'ecmwf_ifs025',
  radiationShiftHours: 0,
});

// Controlled common-window comparison (all 3 models strictly aligned from 2024-03-07T00:00Z onward)
const COMMON_START_MS = Date.parse('2024-03-07T00:00:00Z');
const pvCommon = pvRows.filter((r) => r.tsMs >= COMMON_START_MS);
const controlledCommonWindow = {
  startUtc: '2024-03-07T00:00:00Z',
  note: 'Controls for ECMWF archive start date (2024-03-06T16:00Z) so GFS, ICON, and ECMWF are compared on identical train, validation, and test timestamps.',
  gfs_seamless: evaluateNwpSolarExperiment({ pvRows: pvCommon, nwpRows, nwpModelName: 'gfs_seamless', radiationShiftHours: 0 }),
  icon_seamless: evaluateNwpSolarExperiment({ pvRows: pvCommon, nwpRows, nwpModelName: 'icon_seamless', radiationShiftHours: 0 }),
  ecmwf_ifs025: evaluateNwpSolarExperiment({ pvRows: pvCommon, nwpRows, nwpModelName: 'ecmwf_ifs025', radiationShiftHours: 0 }),
};

// Sensitivity check: hour-ending -> hour-beginning alignment (+1h on mean radiation only)
const gfsHourEndingSensitivity = evaluateNwpSolarExperiment({
  pvRows,
  nwpRows,
  nwpModelName: 'gfs_seamless',
  radiationShiftHours: 1,
});

const output = {
  schemaVersion: '1.0.0',
  phase: '6A',
  generatedAt: new Date().toISOString(),
  site: {
    datasetName: 'NREL PVDAQ 2023 Solar Data Prize (System 2107, 2024 Slice)',
    assetId: 'Farm Solar Array (System 2107)',
    location: 'Arbuckle, CA, USA (38.9963° N, -122.1341° W)',
    ratedCapacityKw: 893,
    doi: '10.25984/1846021',
    license: 'CC-BY-4.0',
  },
  weatherSource: {
    provider: 'Open-Meteo Previous Runs API',
    endpoint: 'https://previous-runs-api.open-meteo.com/v1/forecast',
    leadCohort: 'previous_day1 (nominal 24h day-ahead)',
    dataLicense: 'CC-BY-4.0',
    apiTerms: 'Non-commercial free tier; commercial use requires paid Open-Meteo subscription or AGPLv3 self-host.',
    note: 'Single Runs API returned HTTP 400 for 2024 runs. Historical Forecast API stitches 0-3/6h hours (not day-ahead).',
  },
  primaryExperiment: gfsStrict,
  secondaryModelComparisons: {
    icon_seamless_strict: iconStrict,
    ecmwf_ifs025_strict: ecmwfStrict,
  },
  controlledCommonWindowComparison: controlledCommonWindow,
  alignmentSensitivity: {
    gfs_seamless_hour_ending_plus1h: gfsHourEndingSensitivity,
  },
};

const outPath = path.resolve('data/benchmarks/nwp_benchmark_results.json');
fs.writeFileSync(outPath, JSON.stringify(output, null, 2));

function summarize(exp) {
  const b = exp.baselineSeasonal24h;
  const rows = [
    exp.tracks.historyOnly,
    exp.tracks.archivedNwpPlusLags,
    exp.tracks.archivedNwpOnly,
    exp.tracks.weatherOracleDiagnostic,
  ];
  return {
    model: exp.nwpModelName,
    shiftH: exp.radiationShiftHours,
    testPeriod: `${exp.periods.test.from} -> ${exp.periods.test.to}`,
    nTest: exp.tracks.historyOnly.samples,
    baseline24hRmse: b.rmse,
    results: rows.map((r) => ({
      track: r.trackId,
      oracle: r.isOracleDiagnostic,
      rmse: r.rmse,
      mae: r.mae,
      nMaePct: r.nMaePct,
      r2: r.r2,
      skillVs24h: r.skillVsSeasonal24h,
      skillVsHist: r.skillVsHistoryOnly,
      daylightRmse: r.daylightOnly.rmse,
      picpFullAsym: r.intervals.asymmetricQuantileFullVal.picpPct,
      picpConf30d: r.intervals.conformalRecent30dVal.picpPct,
      widthConf30d: r.intervals.conformalRecent30dVal.meanWidthKw,
    })),
  };
}

console.log(JSON.stringify({
  written: outPath,
  primary: summarize(gfsStrict),
  icon: summarize(iconStrict),
  ecmwf: summarize(ecmwfStrict),
  gfsPlus1hSensitivity: summarize(gfsHourEndingSensitivity),
}, null, 2));
