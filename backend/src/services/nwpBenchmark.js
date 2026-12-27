import { clamp, round } from './physics.js';
import { computeForecastMetrics, fitRidgeRegression } from './forecasting.js';
import { computeIntervalMetrics, computeSolarElevationDeg } from './benchmarkForecast.js';

const HOUR_MS = 3_600_000;

function calendarFeatures(tsMs) {
  const d = new Date(tsMs);
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60;
  const startOfYear = Date.UTC(d.getUTCFullYear(), 0, 1);
  const doy = Math.floor((tsMs - startOfYear) / 86_400_000) + 1;
  const hrRad = (2 * Math.PI * hour) / 24;
  const doyRad = (2 * Math.PI * doy) / 365.25;
  return [Math.sin(hrRad), Math.cos(hrRad), Math.sin(doyRad), Math.cos(doyRad)];
}

function quantile(arr, q) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const pos = clamp(Math.floor(sorted.length * q), 0, sorted.length - 1);
  return sorted[pos];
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

function buildIntervals(actuals, preds, valResFull, valResRecent, bounds) {
  const fullLo = quantile(valResFull, 0.05);
  const fullHi = quantile(valResFull, 0.95);
  const confFull = quantile(valResFull.map(Math.abs), 0.9);
  const confRecent = valResRecent.length >= 24
    ? quantile(valResRecent.map(Math.abs), 0.9)
    : confFull;

  return {
    asymmetricQuantileFullVal: computeIntervalMetrics(actuals, preds, fullLo, fullHi, {
      ...bounds,
      calibrationSamples: valResFull.length,
      method: 'asymmetric_quantile_full_val',
    }),
    conformalFullVal: computeIntervalMetrics(actuals, preds, -confFull, confFull, {
      ...bounds,
      calibrationSamples: valResFull.length,
      method: 'split_conformal_full_val',
    }),
    conformalRecent30dVal: computeIntervalMetrics(actuals, preds, -confRecent, confRecent, {
      ...bounds,
      calibrationSamples: valResRecent.length,
      method: 'split_conformal_recent_30d_val',
    }),
  };
}

/**
 * Fair 3-way day-ahead (24h) solar generation experiment:
 *   A. History-Only Direct 24h Ridge (past PV lags + deterministic calendar + night clamp)
 *   B. Archived-NWP-Informed Direct 24h Ridge (strictly archived `issued_at <= originMs` weather forecasts)
 *      - B1: Archived NWP + past PV lags + calendar + night clamp
 *      - B2: Archived NWP only (no PV lags, isolates pure NWP signal)
 *   C. Perfect-Future-Weather Oracle Diagnostic (observed target-hour POA + temp, explicitly NOT operational)
 *
 * ALL tracks are evaluated on the EXACT SAME held-out valid UTC timestamps (`targetMs`)
 * using purged 3-way chronological splits (train-only scaling, validation-only interval calibration).
 */
export function evaluateNwpSolarExperiment({
  pvRows,
  nwpRows,
  nwpModelName,
  siteCoords = { latitude: 38.996306, longitude: -122.134111 },
  ratedCapacityKw = 893,
  horizonHours = 24,
  ridgeLambda = 1.5,
  trainFrac = 0.6,
  valFrac = 0.2,
  solarNightThresholdDeg = -2.0,
  radiationShiftHours = 0, // 0 = strictly causal valid_at === targetMs; 1 = hour-ending sensitivity test
  returnSeries = false,
}) {
  const pvByMs = new Map();
  for (const r of pvRows) {
    pvByMs.set(r.tsMs, r);
  }

  const nwpByValidMs = new Map();
  let rejectedNonCausalNwp = 0;
  for (const n of nwpRows) {
    if (n.model !== nwpModelName) continue;
    // Enforce causal metadata integrity on raw archived row
    if (!Number.isFinite(n.issuedMs) || !Number.isFinite(n.validMs) || n.issuedMs > n.validMs) {
      rejectedNonCausalNwp += 1;
      continue;
    }
    nwpByValidMs.set(n.validMs, n);
  }

  const allTargetMs = [...pvByMs.keys()].sort((a, b) => a - b);
  const aligned = [];

  let skippedIncompletePv = 0;
  let skippedMissingLags = 0;
  let skippedMissingNwp = 0;
  let skippedNonCausalOrigin = 0;
  let skippedMissingObsWeather = 0;

  for (const targetMs of allTargetMs) {
    const tRow = pvByMs.get(targetMs);
    if (!tRow?.isComplete || !Number.isFinite(tRow.powerKw)) {
      skippedIncompletePv += 1;
      continue;
    }
    const originMs = targetMs - horizonHours * HOUR_MS;
    const oRow = pvByMs.get(originMs);
    const b168 = pvByMs.get(targetMs - 168 * HOUR_MS);
    const ma24 = meanOfValidWindow(pvByMs, originMs, 24, 20);
    if (!oRow?.isComplete || !Number.isFinite(oRow.powerKw) || !b168?.isComplete || !Number.isFinite(b168.powerKw) || ma24 === null) {
      skippedMissingLags += 1;
      continue;
    }

    const nwp = nwpByValidMs.get(targetMs);
    const nwpRadShifted = radiationShiftHours === 0 ? nwp : nwpByValidMs.get(targetMs + radiationShiftHours * HOUR_MS);
    if (
      !nwp ||
      !nwpRadShifted ||
      !Number.isFinite(nwp.ghiInstantWm2) ||
      !Number.isFinite(nwpRadShifted.ghiWm2) ||
      !Number.isFinite(nwpRadShifted.dniWm2) ||
      !Number.isFinite(nwpRadShifted.dhiWm2) ||
      !Number.isFinite(nwp.ambientTempC) ||
      !Number.isFinite(nwp.cloudCoverPct) ||
      !Number.isFinite(nwp.windSpeed10mMs)
    ) {
      skippedMissingNwp += 1;
      continue;
    }

    // Strict causal guard: forecast used at `originMs` must not have been issued after `originMs`
    // (When radiationShiftHours === 1, note this is an explicit hour-ending sensitivity experiment.)
    if (radiationShiftHours === 0 && nwp.issuedMs > originMs) {
      skippedNonCausalOrigin += 1;
      continue;
    }

    // Require observed target-hour weather so Track C (Oracle) shares identical timestamps with A & B
    if (!Number.isFinite(tRow.irradianceWm2) || !Number.isFinite(tRow.ambientTempC)) {
      skippedMissingObsWeather += 1;
      continue;
    }

    const cal = calendarFeatures(targetMs);
    const elevDeg = computeSolarElevationDeg(targetMs, siteCoords.latitude, siteCoords.longitude);

    aligned.push({
      originMs,
      targetMs,
      validAtIso: new Date(targetMs).toISOString(),
      nwpIssuedAtIso: new Date(nwp.issuedMs).toISOString(),
      nwpLeadHours: nwp.leadHours,
      elevDeg,
      y: tRow.powerKw,
      baseline24h: oRow.powerKw,
      xHistoryOnly: [oRow.powerKw, b168.powerKw, ma24, ...cal],
      xNwpWithLags: [
        nwp.ghiInstantWm2,
        nwpRadShifted.ghiWm2,
        nwpRadShifted.dniWm2,
        nwpRadShifted.dhiWm2,
        nwp.ambientTempC,
        nwp.cloudCoverPct,
        nwp.windSpeed10mMs,
        nwp.ghiInstantWm2 * nwp.ambientTempC * 0.01,
        oRow.powerKw,
        b168.powerKw,
        ma24,
        ...cal,
      ],
      xNwpOnly: [
        nwp.ghiInstantWm2,
        nwpRadShifted.ghiWm2,
        nwpRadShifted.dniWm2,
        nwpRadShifted.dhiWm2,
        nwp.ambientTempC,
        nwp.cloudCoverPct,
        nwp.windSpeed10mMs,
        nwp.ghiInstantWm2 * nwp.ambientTempC * 0.01,
        ...cal,
      ],
      xOracle: [
        tRow.irradianceWm2,
        tRow.irradianceWm2 * tRow.ambientTempC * 0.01,
        tRow.ambientTempC,
        oRow.powerKw,
        b168.powerKw,
        ma24,
        ...cal,
      ],
    });
  }

  if (aligned.length < 300) {
    throw new Error(`Insufficient aligned rows for NWP 3-way experiment (${aligned.length}) for model=${nwpModelName}`);
  }

  // Purged 3-way chronological split
  const tEndMs = aligned[Math.floor(aligned.length * trainFrac)].targetMs;
  const vEndMs = aligned[Math.floor(aligned.length * (trainFrac + valFrac))].targetMs;
  const recentCutoffMs = vEndMs - 30 * 24 * HOUR_MS;

  const train = aligned.filter((s) => s.targetMs <= tEndMs);
  const val = aligned.filter((s) => s.originMs > tEndMs && s.targetMs <= vEndMs);
  const test = aligned.filter((s) => s.originMs > vEndMs);

  const bounds = { minVal: 0, maxVal: ratedCapacityKw * 1.1 };
  const clampSolar = (rawPred, elevDeg) => {
    if (elevDeg < solarNightThresholdDeg) return 0;
    return clamp(rawPred, 0, ratedCapacityKw * 1.1);
  };

  // Baseline on exact test timestamps
  const testActuals = test.map((s) => s.y);
  const testBaseline24h = test.map((s) => s.baseline24h);
  const baselineMetrics = computeForecastMetrics(testActuals, testBaseline24h, ratedCapacityKw, null);

  function evaluateTrack({ trackId, label, xKey, isOracleDiagnostic, warning = null, historyRefRmse = null }) {
    const model = fitRidgeRegression(train.map((s) => s[xKey]), train.map((s) => s.y), ridgeLambda);
    const valEntries = val.map((s) => {
      const pred = clampSolar(model.predict(s[xKey]), s.elevDeg);
      return { targetMs: s.targetMs, residual: s.y - pred };
    });
    const valFull = valEntries.map((e) => e.residual);
    const valRecent = valEntries.filter((e) => e.targetMs >= recentCutoffMs).map((e) => e.residual);

    const testPreds = test.map((s) => clampSolar(model.predict(s[xKey]), s.elevDeg));
    const fullMetrics = computeForecastMetrics(testActuals, testPreds, ratedCapacityKw, baselineMetrics.rmse);
    const intervals = buildIntervals(testActuals, testPreds, valFull, valRecent, bounds);

    // Daylight-only subset (astronomical elevation > 0 deg — zero weather used to define mask!)
    const dayIdx = [];
    for (let i = 0; i < test.length; i += 1) {
      if (test[i].elevDeg > 0) dayIdx.push(i);
    }
    const dayActuals = dayIdx.map((i) => testActuals[i]);
    const dayPreds = dayIdx.map((i) => testPreds[i]);
    const dayBase = dayIdx.map((i) => testBaseline24h[i]);
    const dayBaseMetrics = computeForecastMetrics(dayActuals, dayBase, ratedCapacityKw, null);
    const dayMetrics = computeForecastMetrics(dayActuals, dayPreds, ratedCapacityKw, dayBaseMetrics.rmse);

    const skillVsHistoryOnly = historyRefRmse && historyRefRmse > 0
      ? round(1 - fullMetrics.rmse / historyRefRmse, 4)
      : 0;

    return {
      trackId,
      label,
      isOracleDiagnostic,
      ...(warning ? { warning } : {}),
      horizonHours,
      samples: test.length,
      ...fullMetrics,
      skillVsSeasonal24h: fullMetrics.skillScore,
      skillVsHistoryOnly,
      intervals,
      daylightOnly: {
        samples: dayIdx.length,
        baselineRmse: dayBaseMetrics.rmse,
        ...dayMetrics,
      },
      _rmseRaw: fullMetrics.rmse,
      _testPreds: testPreds,
    };
  }

  const trackA = evaluateTrack({
    trackId: 'A_history_only_direct_24h',
    label: 'A. History-Only Direct 24h Ridge (no weather forecast)',
    xKey: 'xHistoryOnly',
    isOracleDiagnostic: false,
  });

  const histRmse = trackA._rmseRaw;

  const trackB1 = evaluateTrack({
    trackId: 'B1_archived_nwp_plus_lags_24h',
    label: `B1. Archived NWP (${nwpModelName}, previous_day1) + PV Lags Direct 24h`,
    xKey: 'xNwpWithLags',
    isOracleDiagnostic: false,
    historyRefRmse: histRmse,
  });

  const trackB2 = evaluateTrack({
    trackId: 'B2_archived_nwp_only_24h',
    label: `B2. Archived NWP (${nwpModelName}, previous_day1) Only (no PV lags)`,
    xKey: 'xNwpOnly',
    isOracleDiagnostic: false,
    historyRefRmse: histRmse,
  });

  const trackC = evaluateTrack({
    trackId: 'C_perfect_weather_oracle_diagnostic',
    label: 'C. Perfect-Future-Weather Oracle Diagnostic (observed POA + temp)',
    xKey: 'xOracle',
    isOracleDiagnostic: true,
    warning: 'ORACLE UPPER-BOUND DIAGNOSTIC ONLY — NOT AN OPERATIONAL FORECAST. Uses observed target-hour POA irradiance and ambient temperature unavailable at forecast issue time.',
    historyRefRmse: histRmse,
  });

  const testSeries = returnSeries
    ? test.map((s, i) => ({
        originMs: s.originMs,
        targetMs: s.targetMs,
        validAtIso: s.validAtIso,
        nwpIssuedAtIso: s.nwpIssuedAtIso,
        actualKw: s.y,
        seasonal24Kw: s.baseline24h,
        historyOnlyKw: trackA._testPreds[i],
        archivedNwpPlusLagsKw: trackB1._testPreds[i],
        archivedNwpOnlyKw: trackB2._testPreds[i],
        oracleKw: trackC._testPreds[i],
      }))
    : null;

  // Strip internal helpers
  for (const t of [trackA, trackB1, trackB2, trackC]) {
    delete t._rmseRaw;
    delete t._testPreds;
  }

  return {
    nwpModelName,
    radiationShiftHours,
    causalAlignmentNote: radiationShiftHours === 0
      ? 'Strictly causal zero-shift alignment: NWP valid_at === PVDAQ target timestamp AND issued_at <= originMs (targetMs - 24h).'
      : `Sensitivity test: preceding-hour mean radiation fields (ghi, dni, dhi) shifted +${radiationShiftHours}h to align Open-Meteo hour-ending averages with PVDAQ hour-beginning buckets (nominal issued_at = targetMs - ${24 - radiationShiftHours}h).`,
    horizonHours,
    ratedCapacityKw,
    solarNightClampApplied: true,
    solarNightThresholdDeg,
    identicalTestTimestampsVerified: true,
    splitStrategy: 'purged 3-way chronological (targetMs <= tEnd; originMs > tEnd & targetMs <= vEnd; originMs > vEnd)',
    dataQualityStats: {
      totalPvHours: allTargetMs.length,
      alignedHours: aligned.length,
      skippedIncompletePv,
      skippedMissingLags,
      skippedMissingNwp,
      skippedNonCausalOrigin,
      skippedMissingObsWeather,
      rejectedNonCausalNwp,
    },
    periods: {
      train: { samples: train.length, from: train[0].validAtIso, to: train[train.length - 1].validAtIso },
      validation: { samples: val.length, from: val[0].validAtIso, to: val[val.length - 1].validAtIso },
      test: { samples: test.length, from: test[0].validAtIso, to: test[test.length - 1].validAtIso },
    },
    baselineSeasonal24h: {
      ...baselineMetrics,
      skillVsSeasonal24h: 0,
      daylightOnlySamples: test.filter((s) => s.elevDeg > 0).length,
    },
    tracks: {
      historyOnly: trackA,
      archivedNwpPlusLags: trackB1,
      archivedNwpOnly: trackB2,
      weatherOracleDiagnostic: trackC,
    },
    ...(returnSeries ? { testSeries } : {}),
  };
}
