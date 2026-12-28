import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../config.js';
import { AppError } from '../http/validate.js';

const jsonCache = new Map();

function readJsonIfExists(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const cached = jsonCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.data;
    }
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    jsonCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, data });
    return data;
  } catch {
    jsonCache.delete(filePath);
    return null;
  }
}

/**
 * Read-only loader for committed real-world historical benchmark results & provenance metadata.
 * Never reads or returns raw CSV dataset rows.
 */
export function loadRealBenchmarksSummary() {
  const benchDir = path.join(REPO_ROOT, 'data', 'benchmarks');
  const results = readJsonIfExists(path.join(benchDir, 'benchmark_results.json'));
  if (!results || !results.tracks) {
    throw new AppError(404, 'BENCHMARKS_NOT_FOUND', 'Committed benchmark results are not available.');
  }

  const kManifest = readJsonIfExists(path.join(benchDir, 'kelmarsh_wt1_2017_manifest.json'));
  const pManifest = readJsonIfExists(path.join(benchDir, 'pvdaq_2107_2024_manifest.json'));

  const wind = results.tracks.kelmarsh_wt1_2017_wind;
  const solar = results.tracks.pvdaq_2107_2024_solar;

  if (!wind || !solar) {
    throw new AppError(500, 'BENCHMARK_SCHEMA_ERROR', 'Expected separate wind and solar benchmark tracks.');
  }

  return {
    schemaVersion: results.schemaVersion || '2.0.0',
    generatedAt: results.generatedAt,
    methodologyNotes: results.methodologyNotes || [],
    strictlySeparateSites: true,
    rawDataExposed: false,
    tracks: {
      wind: {
        trackId: 'kelmarsh_wt1_2017_wind',
        assetType: 'wind',
        datasetName: wind.datasetName,
        assetId: wind.assetId,
        location: wind.location,
        ratedCapacityKw: wind.ratedCapacityKw,
        doi: wind.doi,
        license: wind.license,
        publisher: kManifest?.publisher || null,
        attribution: kManifest?.attribution || null,
        measurementPeriod: wind.measurementPeriod,
        measurementContext: wind.measurementContext,
        splitStrategy: wind.splitStrategy,
        intervalCalibrationSource: wind.intervalCalibrationSource,
        solarNightClampApplied: Boolean(wind.solarNightClampApplied),
        dataQualitySummary: {
          ...wind.dataQualityStats,
          ...(kManifest?.hourlySummary || {}),
        },
        boundaries: wind.boundaries,
        periods: wind.periods,
        historyOnlyDirect: wind.historyOnlyDirect,
        historyOnlyRecursive: wind.historyOnlyRecursive,
        weatherOracleDiagnostic: wind.weatherOracleDiagnostic,
      },
      solar: {
        trackId: 'pvdaq_2107_2024_solar',
        assetType: 'solar',
        datasetName: solar.datasetName,
        assetId: solar.assetId,
        location: solar.location,
        ratedCapacityKw: solar.ratedCapacityKw,
        doi: solar.doi,
        license: solar.license,
        publisher: pManifest?.publisher || null,
        noteOnNist: pManifest?.noteOnNist || null,
        measurementPeriod: solar.measurementPeriod,
        measurementContext: solar.measurementContext,
        splitStrategy: solar.splitStrategy,
        intervalCalibrationSource: solar.intervalCalibrationSource,
        solarNightClampApplied: Boolean(solar.solarNightClampApplied),
        dataQualitySummary: {
          ...solar.dataQualityStats,
          ...(pManifest?.hourlySummary || {}),
        },
        boundaries: solar.boundaries,
        periods: solar.periods,
        historyOnlyDirect: solar.historyOnlyDirect,
        historyOnlyRecursive: solar.historyOnlyRecursive,
        weatherOracleDiagnostic: solar.weatherOracleDiagnostic,
      },
    },
  };
}
