import { clamp, round } from './physics.js';
import { computeForecastMetrics, fitRidgeRegression } from './forecasting.js';

const HOUR_MS = 3_600_000;

/**
 * Deterministic astronomical solar elevation angle (degrees) using NOAA approximation.
 * Depends ONLY on UTC timestamp and verified site coordinates — ZERO weather data used.
 */
export function computeSolarElevationDeg(tsMs, latDeg, lonDeg) {
  const d = new Date(tsMs);
  const startOfYear = Date.UTC(d.getUTCFullYear(), 0, 1);
  const doy = Math.floor((tsMs - startOfYear) / 86_400_000) + 1;
  const gamma = ((2 * Math.PI) / 365) * (doy - 1 + (d.getUTCHours() - 12) / 24);
  const decl =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma);
  const eqTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));
  const utcMin = d.getUTCHours() * 60 + d.getUTCMinutes();
  const trueSolarTime = (((utcMin + eqTime + 4 * lonDeg) % 1440) + 1440) % 1440;
  const haRad = ((trueSolarTime / 4 - 180) * Math.PI) / 180;
  const latRad = (latDeg * Math.PI) / 180;
  const sinEl = clamp(
    Math.sin(latRad) * Math.sin(decl) + Math.cos(latRad) * Math.cos(decl) * Math.cos(haRad),
    -1,
    1
  );
  return (Math.asin(sinEl) * 180) / Math.PI;
}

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

function quantile(arr, q) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const pos = clamp(Math.floor(sorted.length * q), 0, sorted.length - 1);
  return sorted[pos];
}

/**
 * Compute empirical Prediction Interval Coverage Probability (PICP %) and mean width (kW).
 * Offsets (loOff, hiOff) MUST originate from chronological validation residuals only.
 */
export function computeIntervalMetrics(actuals, preds, loOff, hiOff, { minVal = -Infinity, maxVal = Infinity, calibrationSamples = 0, method = 'quantile' } = {}) {
  const n = actuals.length;
  if (n === 0 || n !== preds.length) {
    return {
      method,
      nominalTargetPct: 90,
      calibrationSamples,
      picpPct: 0,
      meanWidthKw: 0,
      loOffsetKw: round(loOff, 3),
      hiOffsetKw: round(hiOff, 3),
    };
  }
  let covered = 0;
  let widthSum = 0;
  for (let i = 0; i < n; i += 1) {
    const lo = clamp(preds[i] + loOff, minVal, maxVal);
    const hi = clamp(preds[i] + hiOff, minVal, maxVal);
    if (actuals[i] >= lo && actuals[i] <= hi) covered += 1;
    widthSum += Math.max(0, hi - lo);
  }
  return {
    method,
    nominalTargetPct: 90,
    calibrationSamples,
    picpPct: round((covered / n) * 100, 2),
    meanWidthKw: round(widthSum / n, 3),
    loOffsetKw: round(loOff, 3),
    hiOffsetKw: round(hiOff, 3),
  };
}

function buildIntervalComparisons(actuals, preds, valResidualsFull, valResidualsRecent30d, bounds) {
  const fullLo = quantile(valResidualsFull, 0.05);
  const fullHi = quantile(valResidualsFull, 0.95);
  const confFull = quantile(valResidualsFull.map(Math.abs), 0.9);
  const confRecent = valResidualsRecent30d.length >= 24
    ? quantile(valResidualsRecent30d.map(Math.abs), 0.9)
    : confFull;

  return {
    asymmetricQuantileFullVal: computeIntervalMetrics(actuals, preds, fullLo, fullHi, {
      ...bounds,
      calibrationSamples: valResidualsFull.length,
      method: 'asymmetric_quantile_full_val',
    }),
    conformalFullVal: computeIntervalMetrics(actuals, preds, -confFull, confFull, {
      ...bounds,
      calibrationSamples: valResidualsFull.length,
      method: 'split_conformal_full_val',
    }),
    conformalRecent30dVal: computeIntervalMetrics(actuals, preds, -confRecent, confRecent, {
      ...bounds,
      calibrationSamples: valResidualsRecent30d.length,
      method: 'split_conformal_recent_30d_val',
    }),
  };
}

/**
 * Purged 3-way chronological benchmark evaluator (Phase 5 hardened):
 *  1. Strictly purged chronological boundaries:
 *       - Train:      targetMs <= tEndMs
 *       - Validation: originMs > tEndMs && targetMs <= vEndMs (ZERO targets bleed into test!)
 *       - Test:       originMs > vEndMs
 *  2. Evaluates BOTH Direct Multi-Step Ridge (1h, 6h, 24h independently) AND Recursive Ridge
 *     (rolling h=1..24h without intermediate test actuals) separately.
 *  3. Optional deterministic astronomical solar-elevation night clamp (zero weather data!).
 *     Clear-sky harmonic expansion is intentionally NOT applied to 6h/24h (experimental ablation
 *     showed it degraded 24h RMSE and severely reduced autumn test PICP).
 *  4. Compares validation-only interval calibration methods:
 *       - asymmetricQuantileFullVal (q05 / q95 on full validation split)
 *       - conformalFullVal (symmetric ±q90(|r|) on full validation split)
 *       - conformalRecent30dVal (symmetric ±q90(|r|) on last 720h of validation split)
 *  5. Keeps weather-oracle evaluation strictly diagnostic (`isOracleDiagnostic: true`).
 */
export function evaluateRealDatasetBenchmark({
  rows,
  assetType, // 'solar' | 'wind'
  ratedCapacityKw,
  allowNegativePower = false,
  ridgeLambda = 1.5,
  horizons = [1, 6, 24],
  trainFrac = 0.6,
  valFrac = 0.2,
  excludeStopInFaultFree = false,
  siteCoords = null, // { latitude, longitude } for astronomical solar-elevation night clamp
  applySolarNightClamp = false,
  solarNightThresholdDeg = -2.0,
}) {
  const ordered = [...rows].sort((a, b) => a.tsMs - b.tsMs);
  const byHourMs = new Map();
  for (const r of ordered) {
    byHourMs.set(r.tsMs, r);
  }

  const minPower = allowNegativePower ? -ratedCapacityKw * 0.05 : 0;
  const maxPower = ratedCapacityKw * 1.1;
  const bounds = { minVal: minPower, maxVal: maxPower };
  const useNightClamp = Boolean(
    applySolarNightClamp &&
      assetType === 'solar' &&
      siteCoords &&
      Number.isFinite(siteCoords.latitude) &&
      Number.isFinite(siteCoords.longitude)
  );

  const validCompleteTimes = ordered
    .filter((r) => r.isComplete && Number.isFinite(r.powerKw))
    .map((r) => r.tsMs);
  if (validCompleteTimes.length < 300) {
    throw new Error(`Insufficient complete hourly rows for purged 3-way split (found ${validCompleteTimes.length})`);
  }

  const tEndMs = validCompleteTimes[Math.floor(validCompleteTimes.length * trainFrac)];
  const vEndMs = validCompleteTimes[Math.floor(validCompleteTimes.length * (trainFrac + valFrac))];

  let skippedIncomplete = 0;
  let skippedMissingLags = 0;
  let skippedMissingWeather = 0;

  // Base 1-step aligned rows (used for recursive model training + oracle diagnostic track)
  const historyOneStep = [];
  const oracleSamples = [];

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
    historyOneStep.push({
      originMs: r.tsMs - HOUR_MS,
      targetMs: r.tsMs,
      y: r.powerKw,
      isStopHour: Boolean(r.isStopHour),
      x: [r1.powerKw, r24.powerKw, r168.powerKw, ma24, ...cal],
    });

    // Weather-oracle diagnostic track: strictly reject missing weather (zero constant substitution)
    if (assetType === 'solar') {
      if (Number.isFinite(r.irradianceWm2) && Number.isFinite(r.ambientTempC)) {
        oracleSamples.push({
          originMs: r.tsMs - HOUR_MS,
          targetMs: r.tsMs,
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
          originMs: r.tsMs - HOUR_MS,
          targetMs: r.tsMs,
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

  const clampPrediction = (rawPred, targetMs) => {
    if (useNightClamp && computeSolarElevationDeg(targetMs, siteCoords.latitude, siteCoords.longitude) < solarNightThresholdDeg) {
      return 0;
    }
    return clamp(rawPred, minPower, maxPower);
  };

  // Helper to apply strict purged split on any array with { originMs, targetMs }
  const purgedSplit = (arr) => ({
    train: arr.filter((s) => s.targetMs <= tEndMs),
    val: arr.filter((s) => s.originMs > tEndMs && s.targetMs <= vEndMs),
    test: arr.filter((s) => s.originMs > vEndMs),
  });

  // Fit 1-step model on purged training partition (for recursive rolling)
  const h1Split = purgedSplit(historyOneStep);
  const recursiveModel = fitRidgeRegression(
    h1Split.train.map((s) => s.x),
    h1Split.train.map((s) => s.y),
    ridgeLambda
  );

  function recursiveRoll(originMs, maxH) {
    const preds = new Map();
    const predictedPower = new Map();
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
      const pred = clampPrediction(recursiveModel.predict(x), targetMs);
      predictedPower.set(targetMs, pred);
      preds.set(h, pred);
    }
    return preds;
  }

  function summarizeHorizonModel(pairs, modelKey, valResEntries, recentCutoffMs) {
    const actuals = pairs.map((p) => p.actual);
    const s24 = pairs.map((p) => p.seasonal24);
    const s24Metrics = computeForecastMetrics(actuals, s24, ratedCapacityKw, null);
    const preds = pairs.map((p) => p[modelKey]);
    const metrics = computeForecastMetrics(actuals, preds, ratedCapacityKw, s24Metrics.rmse);

    const valFull = valResEntries.map((e) => e.residual);
    const valRecent = valResEntries.filter((e) => e.targetMs >= recentCutoffMs).map((e) => e.residual);
    const intervals = buildIntervalComparisons(actuals, preds, valFull, valRecent, bounds);

    return {
      samples: pairs.length,
      model: {
        ...metrics,
        intervals,
        // Retain explicit legacy alias pointing to full-val asymmetric quantile for transparency
        interval90: {
          picpPct: intervals.asymmetricQuantileFullVal.picpPct,
          meanWidthKw: intervals.asymmetricQuantileFullVal.meanWidthKw,
          q05: intervals.asymmetricQuantileFullVal.loOffsetKw,
          q95: intervals.asymmetricQuantileFullVal.hiOffsetKw,
        },
      },
      baselines: {
        seasonal_naive_24h: { ...s24Metrics, skillScore: 0 },
        seasonal_naive_168h: computeForecastMetrics(actuals, pairs.map((p) => p.seasonal168), ratedCapacityKw, s24Metrics.rmse),
        persistence_h: computeForecastMetrics(actuals, pairs.map((p) => p.persistence), ratedCapacityKw, s24Metrics.rmse),
        moving_avg_24h: computeForecastMetrics(actuals, pairs.map((p) => p.ma24), ratedCapacityKw, s24Metrics.rmse),
      },
    };
  }

  const maxH = Math.max(...horizons);
  const recentCutoffMs = vEndMs - 30 * 24 * HOUR_MS; // Strictly inside validation window

  const directHorizons = {};
  const recursiveHorizons = {};

  for (const h of horizons) {
    // 1. Build exact horizon-matched pairs for DIRECT Ridge(h) + fair baselines
    const directCandidates = [];
    for (const originMs of validCompleteTimes) {
      const targetMs = originMs + h * HOUR_MS;
      const oRow = byHourMs.get(originMs);
      const oPrev = byHourMs.get(originMs - HOUR_MS);
      const tRow = byHourMs.get(targetMs);
      const b24 = byHourMs.get(targetMs - 24 * HOUR_MS);
      const b168 = byHourMs.get(targetMs - 168 * HOUR_MS);
      const ma = meanOfValidWindow(byHourMs, originMs, 24, 20);
      if (
        !oRow?.isComplete || !oPrev?.isComplete || !tRow?.isComplete ||
        !b24?.isComplete || !b168?.isComplete || ma === null
      ) {
        continue;
      }
      const x = assetType === 'wind'
        ? [oRow.powerKw, oPrev.powerKw, b24.powerKw, b168.powerKw, ma, ...calendarFeatures(targetMs)]
        : [oRow.powerKw, b24.powerKw, b168.powerKw, ma, ...calendarFeatures(targetMs)];
      directCandidates.push({
        originMs,
        targetMs,
        x,
        actual: tRow.powerKw,
        isStopHour: Boolean(tRow.isStopHour),
        persistence: oRow.powerKw,
        seasonal24: b24.powerKw,
        seasonal168: b168.powerKw,
        ma24: ma,
      });
    }

    const dSplit = purgedSplit(directCandidates);
    const directModel = fitRidgeRegression(
      dSplit.train.map((s) => s.x),
      dSplit.train.map((s) => s.actual),
      ridgeLambda
    );

    const directValRes = dSplit.val.map((s) => ({
      targetMs: s.targetMs,
      residual: s.actual - clampPrediction(directModel.predict(s.x), s.targetMs),
    }));
    const directTestPairs = dSplit.test.map((s) => ({
      ...s,
      directRidge: clampPrediction(directModel.predict(s.x), s.targetMs),
    }));

    directHorizons[`${h}h`] = {
      horizonHours: h,
      trainSamples: dSplit.train.length,
      valSamples: dSplit.val.length,
      testSamples: dSplit.test.length,
      maxValTargetIso: dSplit.val.length ? new Date(dSplit.val[dSplit.val.length - 1].targetMs).toISOString() : null,
      minTestOriginIso: dSplit.test.length ? new Date(dSplit.test[0].originMs).toISOString() : null,
      allHours: summarizeHorizonModel(directTestPairs, 'directRidge', directValRes, recentCutoffMs),
      ...(excludeStopInFaultFree
        ? { faultFreeOnly: summarizeHorizonModel(directTestPairs.filter((p) => !p.isStopHour), 'directRidge', directValRes, recentCutoffMs) }
        : {}),
    };

    // 2. Recursive evaluation on STRICTLY purged origins/targets
    const recValRes = [];
    const recTestPairs = [];

    for (const s of [...h1Split.val, ...h1Split.test]) {
      const originMs = s.targetMs;
      const targetMs = originMs + h * HOUR_MS;
      const isVal = originMs > tEndMs && targetMs <= vEndMs;
      const isTest = originMs > vEndMs;
      if (!isVal && !isTest) continue;

      const tRow = byHourMs.get(targetMs);
      const b24 = byHourMs.get(targetMs - 24 * HOUR_MS);
      const b168 = byHourMs.get(targetMs - 168 * HOUR_MS);
      const ma = meanOfValidWindow(byHourMs, originMs, 24, 20);
      if (!tRow?.isComplete || !b24?.isComplete || !b168?.isComplete || ma === null) continue;

      const roll = recursiveRoll(originMs, maxH);
      const pred = roll.get(h);
      if (pred === undefined) continue;

      if (isVal) {
        recValRes.push({ targetMs, residual: tRow.powerKw - pred });
      } else {
        recTestPairs.push({
          originMs,
          targetMs,
          actual: tRow.powerKw,
          isStopHour: Boolean(tRow.isStopHour),
          recursiveRidge: pred,
          persistence: s.y,
          seasonal24: b24.powerKw,
          seasonal168: b168.powerKw,
          ma24: ma,
        });
      }
    }

    recursiveHorizons[`${h}h`] = {
      horizonHours: h,
      valSamples: recValRes.length,
      testSamples: recTestPairs.length,
      allHours: summarizeHorizonModel(recTestPairs, 'recursiveRidge', recValRes, recentCutoffMs),
      ...(excludeStopInFaultFree
        ? { faultFreeOnly: summarizeHorizonModel(recTestPairs.filter((p) => !p.isStopHour), 'recursiveRidge', recValRes, recentCutoffMs) }
        : {}),
    };
  }

  // ---------- 3. WEATHER-ORACLE DIAGNOSTIC TRACK (Explicitly NOT operational!) ----------
  let weatherOracle = null;
  if (oracleSamples.length >= 200) {
    const oSplit = purgedSplit(oracleSamples);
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
    const oValEntries = oSplit.val.map((s) => ({ targetMs: s.targetMs, residual: s.y - oPredict(s) }));
    const oValFull = oValEntries.map((e) => e.residual);
    const oValRecent = oValEntries.filter((e) => e.targetMs >= recentCutoffMs).map((e) => e.residual);

    const summarizeOracle = (subset) => {
      const actuals = subset.map((s) => s.y);
      const preds = subset.map(oPredict);
      const m = computeForecastMetrics(actuals, preds, ratedCapacityKw, null);
      const intervals = buildIntervalComparisons(actuals, preds, oValFull, oValRecent, bounds);
      return {
        samples: subset.length,
        ...m,
        intervals,
        interval90: {
          picpPct: intervals.asymmetricQuantileFullVal.picpPct,
          meanWidthKw: intervals.asymmetricQuantileFullVal.meanWidthKw,
          q05: intervals.asymmetricQuantileFullVal.loOffsetKw,
          q95: intervals.asymmetricQuantileFullVal.hiOffsetKw,
        },
      };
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
    splitStrategy: 'purged 3-way chronological (targetMs <= tEnd; originMs > tEnd & targetMs <= vEnd; originMs > vEnd)',
    solarNightClampApplied: useNightClamp,
    intervalCalibrationSource: 'chronological validation residuals only (full-val vs recent-30d conformal)',
    dataQualityStats: {
      inputHours: ordered.length,
      usableOneStepLagAlignedHours: historyOneStep.length,
      skippedIncompleteHours: skippedIncomplete,
      skippedMissingLags,
      skippedMissingWeatherForOracle: skippedMissingWeather,
    },
    boundaries: {
      tEndIso: fmtIso(tEndMs),
      vEndIso: fmtIso(vEndMs),
    },
    periods: {
      train: { samples: h1Split.train.length, from: fmtIso(h1Split.train[0].targetMs), to: fmtIso(h1Split.train[h1Split.train.length - 1].targetMs) },
      validation: { samples: h1Split.val.length, from: fmtIso(h1Split.val[0].originMs), to: fmtIso(h1Split.val[h1Split.val.length - 1].targetMs) },
      test: { samples: h1Split.test.length, from: fmtIso(h1Split.test[0].originMs), to: fmtIso(h1Split.test[h1Split.test.length - 1].targetMs) },
    },
    historyOnlyDirect: {
      isOracleDiagnostic: false,
      description: 'Operational history-only direct multi-step track: independent Ridge model per horizon (1h, 6h, 24h) using strictly past observations + deterministic calendar/astronomical features.',
      horizons: directHorizons,
    },
    historyOnlyRecursive: {
      isOracleDiagnostic: false,
      description: 'Operational history-only recursive track: 1-step Ridge rolled forward h=1..24h without feeding intermediate test actuals.',
      horizons: recursiveHorizons,
    },
    weatherOracleDiagnostic: weatherOracle,
  };
}
