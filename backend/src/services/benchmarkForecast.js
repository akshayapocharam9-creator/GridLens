import { clamp, round } from './physics.js';
import { computeForecastMetrics, fitRidgeRegression } from './forecasting.js';

const HOUR_MS = 3_600_000;

/**
 * Compute deterministic day-of-year and UTC hour cyclical features (always known ahead of time).
 */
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
  let sum = 0;
  let cnt = 0;
  for (let k = 0; k < hours; k += 1) {
    const r = byHourMs.get(endMs - k * HOUR_MS);
    if (r && r.isComplete && Number.isFinite(r.powerKw)) {
      sum += r.powerKw;
      cnt += 1;
    }
  }
  return cnt >= minValid ? sum / cnt : null;
}

/**
 * Compute empirical Prediction Interval Coverage Probability (PICP %) and mean width (kW).
 * Quantiles MUST come from chronological validation residuals (never training or test residuals).
 */
export function computeIntervalMetrics(actuals, preds, q05, q95, { minVal = -Infinity, maxVal = Infinity } = {}) {
  const n = actuals.length;
  if (n === 0 || n !== preds.length) {
    return { picpPct: 0, meanWidthKw: 0, q05: round(q05, 3), q95: round(q95, 3) };
  }
  let covered = 0;
  let widthSum = 0;
  for (let i = 0; i < n; i += 1) {
    const lo = clamp(preds[i] + q05, minVal, maxVal);
    const hi = clamp(preds[i] + q95, minVal, maxVal);
    if (actuals[i] >= lo && actuals[i] <= hi) covered += 1;
    widthSum += Math.max(0, hi - lo);
  }
  return {
    picpPct: round((covered / n) * 100, 2),
    meanWidthKw: round(widthSum / n, 3),
    q05: round(q05, 3),
    q95: round(q95, 3),
  };
}

function quantileSorted(sorted, q) {
  if (!sorted.length) return 0;
  const pos = clamp(Math.floor(sorted.length * q), 0, sorted.length - 1);
  return sorted[pos];
}

/**
 * Rigorous 3-way chronological benchmark evaluator addressing all Phase 4 Stage 5 audit findings:
 *  - Separates `history_only` (operational, NO future weather) from `weather_oracle_diagnostic`.
 *  - Evaluates true recursive multi-step horizons (1h, 6h, 24h) without feeding test intermediate actuals.
 *  - Fair horizon-matched baselines: persistence(h), seasonal_naive(24h), seasonal_naive(168h), ma24.
 *  - 3-way chronological split (60% train / 20% validation / 20% held-out test).
 *  - Prediction intervals calibrated ONLY on validation residuals; reports measured test PICP & width.
 *  - Zero silent constant substitution for missing weather; rejects incomplete lag/MA windows.
 */
export function evaluateRealDatasetBenchmark({
  rows, // [{ tsMs, powerKw, isComplete, isStopHour?, irradianceWm2?, windSpeedMs?, ambientTempC? }]
  assetType, // 'solar' | 'wind'
  ratedCapacityKw,
  allowNegativePower = false,
  ridgeLambda = 1.5,
  horizons = [1, 6, 24],
  trainFrac = 0.6,
  valFrac = 0.2,
  excludeStopInFaultFree = false,
}) {
  const ordered = [...rows].sort((a, b) => a.tsMs - b.tsMs);
  const byHourMs = new Map();
  for (const r of ordered) {
    byHourMs.set(r.tsMs, r);
  }

  const minPower = allowNegativePower ? -ratedCapacityKw * 0.05 : 0;
  const maxPower = ratedCapacityKw * 1.1;

  // Build valid 1-step base samples strictly requiring exact lag alignment (t-1, t-24, t-168, complete 24h MA)
  let skippedIncomplete = 0;
  let skippedMissingLags = 0;
  let skippedMissingWeather = 0;

  const historyOrigins = []; // Rows usable for recursive history_only origins (origin t0 -> target t0+1)
  const oracleSamples = [];  // Rows usable for weather_oracle_diagnostic (target t has valid observed weather)

  for (const r of ordered) {
    if (!r.isComplete || !Number.isFinite(r.powerKw)) {
      skippedIncomplete += 1;
      continue;
    }
    const r1 = byHourMs.get(r.tsMs - HOUR_MS);
    const r24 = byHourMs.get(r.tsMs - 24 * HOUR_MS);
    const r168 = byHourMs.get(r.tsMs - 168 * HOUR_MS);
    const ma24 = meanOfValidWindow(byHourMs, r.tsMs - HOUR_MS, 24, 20);
    if (
      !r1?.isComplete || !Number.isFinite(r1.powerKw) ||
      !r24?.isComplete || !Number.isFinite(r24.powerKw) ||
      !r168?.isComplete || !Number.isFinite(r168.powerKw) ||
      ma24 === null
    ) {
      skippedMissingLags += 1;
      continue;
    }

    const cal = calendarFeatures(r.tsMs);
    const histX = [r1.powerKw, r24.powerKw, r168.powerKw, ma24, ...cal];
    historyOrigins.push({
      tsMs: r.tsMs,
      y: r.powerKw,
      isStopHour: Boolean(r.isStopHour),
      x: histX,
    });

    // Weather-oracle diagnostic track: strictly reject missing weather (NO silent 0 / 26 defaults!)
    if (assetType === 'solar') {
      if (Number.isFinite(r.irradianceWm2) && Number.isFinite(r.ambientTempC)) {
        oracleSamples.push({
          tsMs: r.tsMs,
          y: r.powerKw,
          isStopHour: Boolean(r.isStopHour),
          irradianceWm2: r.irradianceWm2,
          x: [r.irradianceWm2, r.irradianceWm2 * r.ambientTempC * 0.01, r1.powerKw, r24.powerKw, ...cal],
        });
      } else {
        skippedMissingWeather += 1;
      }
    } else if (assetType === 'wind') {
      if (Number.isFinite(r.windSpeedMs) && Number.isFinite(r.ambientTempC)) {
        const w3 = Math.min(r.windSpeedMs, 15) ** 3;
        oracleSamples.push({
          tsMs: r.tsMs,
          y: r.powerKw,
          isStopHour: Boolean(r.isStopHour),
          windSpeedMs: r.windSpeedMs,
          x: [r.windSpeedMs, w3 * 0.001, r.ambientTempC, r1.powerKw, r24.powerKw, ...cal],
        });
      } else {
        skippedMissingWeather += 1;
      }
    }
  }

  function split3Way(arr) {
    const tEnd = Math.floor(arr.length * trainFrac);
    const vEnd = Math.floor(arr.length * (trainFrac + valFrac));
    return {
      train: arr.slice(0, tEnd),
      val: arr.slice(tEnd, vEnd),
      test: arr.slice(vEnd),
    };
  }

  // ---------- 1. HISTORY-ONLY MODEL (1-step trained, rolled RECURSIVELY across h=1..24) ----------
  const hSplit = split3Way(historyOrigins);
  if (hSplit.train.length < 100 || hSplit.val.length < 50 || hSplit.test.length < 50) {
    throw new Error(`Insufficient gap-free history samples for 3-way split (train=${hSplit.train.length}, val=${hSplit.val.length}, test=${hSplit.test.length})`);
  }

  const histModel = fitRidgeRegression(
    hSplit.train.map((s) => s.x),
    hSplit.train.map((s) => s.y),
    ridgeLambda
  );

  // Helper: roll forward recursively from originMs for maxH hours without ANY test intermediate actuals
  function recursiveRoll(originMs, maxH) {
    const preds = new Map(); // horizon h -> predicted kW
    const predictedPower = new Map(); // tsMs -> predicted kW

    const getKnownOrPred = (tsMs) => {
      if (tsMs <= originMs) {
        const row = byHourMs.get(tsMs);
        return row && row.isComplete && Number.isFinite(row.powerKw) ? row.powerKw : null;
      }
      return predictedPower.has(tsMs) ? predictedPower.get(tsMs) : null;
    };

    for (let h = 1; h <= maxH; h += 1) {
      const targetMs = originMs + h * HOUR_MS;
      const p1 = getKnownOrPred(targetMs - HOUR_MS);
      const p24 = getKnownOrPred(targetMs - 24 * HOUR_MS);
      const p168 = getKnownOrPred(targetMs - 168 * HOUR_MS);
      if (p1 === null || p24 === null || p168 === null) break;

      let maSum = 0;
      let maCnt = 0;
      for (let k = 1; k <= 24; k += 1) {
        const pv = getKnownOrPred(targetMs - k * HOUR_MS);
        if (pv !== null) {
          maSum += pv;
          maCnt += 1;
        }
      }
      if (maCnt < 20) break;
      const x = [p1, p24, p168, maSum / maCnt, ...calendarFeatures(targetMs)];
      const rawPred = histModel.predict(x);
      const pred = clamp(rawPred, minPower, maxPower);
      predictedPower.set(targetMs, pred);
      preds.set(h, pred);
    }
    return preds;
  }

  const maxH = Math.max(...horizons);
  // Pre-compute validation residuals per horizon STRICTLY on validation split for interval calibration
  const valResidualsByH = Object.fromEntries(horizons.map((h) => [h, []]));
  const testPairsByH = Object.fromEntries(horizons.map((h) => [h, []]));

  function collectHorizonPairs(segment, isVal) {
    for (const s of segment) {
      const originMs = s.tsMs; // origin power at originMs is known
      const roll = recursiveRoll(originMs, maxH);
      const maOrigin = meanOfValidWindow(byHourMs, originMs, 24, 20);
      if (maOrigin === null) continue;

      for (const h of horizons) {
        const targetMs = originMs + h * HOUR_MS;
        const targetRow = byHourMs.get(targetMs);
        const pred = roll.get(h);
        if (!targetRow || !targetRow.isComplete || !Number.isFinite(targetRow.powerKw) || pred === undefined) continue;

        const b24 = byHourMs.get(targetMs - 24 * HOUR_MS);
        const b168 = byHourMs.get(targetMs - 168 * HOUR_MS);
        if (!b24?.isComplete || !b168?.isComplete) continue;

        if (isVal) {
          valResidualsByH[h].push(targetRow.powerKw - pred);
        } else {
          testPairsByH[h].push({
            originMs,
            targetMs,
            actual: targetRow.powerKw,
            isStopHour: Boolean(targetRow.isStopHour),
            ridge: pred,
            persistence: s.y,
            seasonal24: b24.powerKw,
            seasonal168: b168.powerKw,
            ma24: maOrigin,
          });
        }
      }
    }
  }

  collectHorizonPairs(hSplit.val, true);
  collectHorizonPairs(hSplit.test, false);

  function summarizePairs(pairs, q05, q95) {
    const actuals = pairs.map((p) => p.actual);
    const s24 = pairs.map((p) => p.seasonal24);
    const s24Metrics = computeForecastMetrics(actuals, s24, ratedCapacityKw, null);
    const ridgePreds = pairs.map((p) => p.ridge);
    const ridgeMetrics = computeForecastMetrics(actuals, ridgePreds, ratedCapacityKw, s24Metrics.rmse);
    const pi = computeIntervalMetrics(actuals, ridgePreds, q05, q95, { minVal: minPower, maxVal: maxPower });

    return {
      samples: pairs.length,
      models: {
        ridge_history_recursive: { ...ridgeMetrics, interval90: pi },
        seasonal_naive_24h: { ...s24Metrics, skillScore: 0 },
        seasonal_naive_168h: computeForecastMetrics(actuals, pairs.map((p) => p.seasonal168), ratedCapacityKw, s24Metrics.rmse),
        persistence_h: computeForecastMetrics(actuals, pairs.map((p) => p.persistence), ratedCapacityKw, s24Metrics.rmse),
        moving_avg_24h: computeForecastMetrics(actuals, pairs.map((p) => p.ma24), ratedCapacityKw, s24Metrics.rmse),
      },
    };
  }

  const historyOnlyByHorizon = {};
  for (const h of horizons) {
    const resSorted = [...valResidualsByH[h]].sort((a, b) => a - b);
    const q05 = quantileSorted(resSorted, 0.05);
    const q95 = quantileSorted(resSorted, 0.95);
    const allPairs = testPairsByH[h];
    const entry = {
      horizonHours: h,
      valCalibrationResiduals: resSorted.length,
      allHours: summarizePairs(allPairs, q05, q95),
    };
    if (excludeStopInFaultFree) {
      entry.faultFreeOnly = summarizePairs(allPairs.filter((p) => !p.isStopHour), q05, q95);
    }
    historyOnlyByHorizon[`${h}h`] = entry;
  }

  // ---------- 2. WEATHER-ORACLE DIAGNOSTIC TRACK (Explicitly NOT operational forecasting!) ----------
  let weatherOracle = null;
  if (oracleSamples.length >= 200) {
    const oSplit = split3Way(oracleSamples);
    const oModel = fitRidgeRegression(
      oSplit.train.map((s) => s.x),
      oSplit.train.map((s) => s.y),
      ridgeLambda
    );
    const oPredict = (s) => {
      let p = oModel.predict(s.x);
      if (assetType === 'solar' && s.irradianceWm2 < 5) p = 0;
      return clamp(p, minPower, maxPower);
    };
    const oValRes = oSplit.val.map((s) => s.y - oPredict(s)).sort((a, b) => a - b);
    const oQ05 = quantileSorted(oValRes, 0.05);
    const oQ95 = quantileSorted(oValRes, 0.95);

    const summarizeOracle = (subset) => {
      const actuals = subset.map((s) => s.y);
      const preds = subset.map(oPredict);
      const m = computeForecastMetrics(actuals, preds, ratedCapacityKw, null);
      const pi = computeIntervalMetrics(actuals, preds, oQ05, oQ95, { minVal: minPower, maxVal: maxPower });
      return { samples: subset.length, ...m, interval90: pi };
    };

    weatherOracle = {
      isOracleDiagnostic: true,
      warning: 'DIAGNOSTIC ONLY — NOT AN OPERATIONAL FORECAST. Uses observed target-hour weather covariates unavailable at real forecast issue time.',
      trainSamples: oSplit.train.length,
      valSamples: oSplit.val.length,
      testSamples: oSplit.test.length,
      skippedMissingWeather,
      allHours: summarizeOracle(oSplit.test),
      ...(excludeStopInFaultFree ? { faultFreeOnly: summarizeOracle(oSplit.test.filter((s) => !s.isStopHour)) } : {}),
    };
  }

  const fmtIso = (ms) => new Date(ms).toISOString();
  return {
    assetType,
    ratedCapacityKw,
    splitStrategy: '3-way chronological (train / validation / held-out test, zero shuffle)',
    intervalCalibrationSource: 'chronological validation residuals only (never training or test)',
    dataQualityStats: {
      inputHours: ordered.length,
      usableLagAlignedHours: historyOrigins.length,
      skippedIncompleteHours: skippedIncomplete,
      skippedMissingLags,
      skippedMissingWeatherForOracle: skippedMissingWeather,
    },
    periods: {
      train: { samples: hSplit.train.length, from: fmtIso(hSplit.train[0].tsMs), to: fmtIso(hSplit.train[hSplit.train.length - 1].tsMs) },
      validation: { samples: hSplit.val.length, from: fmtIso(hSplit.val[0].tsMs), to: fmtIso(hSplit.val[hSplit.val.length - 1].tsMs) },
      test: { samples: hSplit.test.length, from: fmtIso(hSplit.test[0].tsMs), to: fmtIso(hSplit.test[hSplit.test.length - 1].tsMs) },
    },
    historyOnlyRecursive: {
      isOracleDiagnostic: false,
      description: 'Operational history-only track: strictly past power lags + deterministic calendar features. Recursive h=1..24h without intermediate actuals.',
      horizons: historyOnlyByHorizon,
    },
    weatherOracleDiagnostic: weatherOracle,
  };
}
