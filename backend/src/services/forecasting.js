import { clamp, computeSolarPowerKw, computeWindPowerKw, round } from './physics.js';
import { AppError } from '../http/validate.js';

/**
 * Solve linear system A * x = b using Gaussian elimination with partial pivoting.
 * Throws if matrix is singular. Used for exact closed-form Ridge Regression.
 */
export function solveLinearSystem(matrixA, vectorB) {
  const n = vectorB.length;
  const A = matrixA.map((row, i) => [...row, vectorB[i]]);

  for (let col = 0; col < n; col += 1) {
    let pivotRow = col;
    let maxVal = Math.abs(A[col][col]);
    for (let r = col + 1; r < n; r += 1) {
      const v = Math.abs(A[r][col]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = r;
      }
    }
    if (maxVal < 1e-12) {
      throw new Error('Matrix is singular or nearly singular');
    }
    if (pivotRow !== col) {
      [A[col], A[pivotRow]] = [A[pivotRow], A[col]];
    }
    const pivot = A[col][col];
    for (let r = col + 1; r < n; r += 1) {
      const factor = A[r][col] / pivot;
      for (let c = col; c <= n; c += 1) {
        A[r][c] -= factor * A[col][c];
      }
    }
  }

  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i -= 1) {
    let sum = A[i][n];
    for (let c = i + 1; c < n; c += 1) {
      sum -= A[i][c] * x[c];
    }
    x[i] = sum / A[i][i];
  }
  return x;
}

/**
 * Fit Standardized Multivariate Ridge Regression strictly on training data.
 * Intercept is NOT penalized. Scaler mean/std are computed solely on trainX (zero leakage).
 */
export function fitRidgeRegression(trainX, trainY, lambda = 1.0) {
  const n = trainX.length;
  const p = trainX[0].length;
  if (n < p + 2) {
    throw new Error('Insufficient training samples for Ridge Regression');
  }

  const means = new Array(p).fill(0);
  const stds = new Array(p).fill(0);
  for (let j = 0; j < p; j += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) sum += trainX[i][j];
    means[j] = sum / n;
    let varSum = 0;
    for (let i = 0; i < n; i += 1) varSum += (trainX[i][j] - means[j]) ** 2;
    stds[j] = Math.sqrt(varSum / n) || 1;
  }

  let yMean = 0;
  for (let i = 0; i < n; i += 1) yMean += trainY[i];
  yMean /= n;

  // Build standardized X^T X + lambda * I and X^T (y - yMean)
  const xtx = Array.from({ length: p }, () => new Array(p).fill(0));
  const xty = new Array(p).fill(0);

  for (let i = 0; i < n; i += 1) {
    const z = new Array(p);
    for (let j = 0; j < p; j += 1) {
      z[j] = (trainX[i][j] - means[j]) / stds[j];
    }
    const yc = trainY[i] - yMean;
    for (let j = 0; j < p; j += 1) {
      xty[j] += z[j] * yc;
      for (let k = j; k < p; k += 1) {
        xtx[j][k] += z[j] * z[k];
      }
    }
  }
  for (let j = 0; j < p; j += 1) {
    xtx[j][j] += lambda;
    for (let k = 0; k < j; k += 1) xtx[j][k] = xtx[k][j];
  }

  const weights = solveLinearSystem(xtx, xty);

  return {
    intercept: yMean,
    weights,
    means,
    stds,
    lambda,
    predict(row) {
      let val = yMean;
      for (let j = 0; j < p; j += 1) {
        val += weights[j] * ((row[j] - means[j]) / stds[j]);
      }
      return val;
    },
  };
}

/**
 * Compute rigorous regression evaluation metrics.
 * Uses capacity-normalized nMAE alongside MAPE (safely masking near-zero denominators for solar).
 */
export function computeForecastMetrics(actuals, preds, ratedCapacityKw = null, baselineRmse = null) {
  const n = actuals.length;
  if (n === 0 || n !== preds.length) {
    return { count: 0, mae: 0, rmse: 0, nmaePct: 0, mapePct: null, r2: 0, bias: 0, skillScore: null };
  }

  let absSum = 0;
  let sqSum = 0;
  let errSum = 0;
  let apeSum = 0;
  let apeCount = 0;
  const meanAct = actuals.reduce((s, v) => s + v, 0) / n;
  let ssTot = 0;
  const minDenom = ratedCapacityKw ? Math.max(1, ratedCapacityKw * 0.08) : 1;

  for (let i = 0; i < n; i += 1) {
    const e = preds[i] - actuals[i];
    errSum += e;
    absSum += Math.abs(e);
    sqSum += e * e;
    ssTot += (actuals[i] - meanAct) ** 2;
    if (Math.abs(actuals[i]) >= minDenom) {
      apeSum += Math.abs(e) / Math.abs(actuals[i]);
      apeCount += 1;
    }
  }

  const mae = absSum / n;
  const rmse = Math.sqrt(sqSum / n);
  const bias = errSum / n;
  const nmaePct = ratedCapacityKw ? (mae / ratedCapacityKw) * 100 : (meanAct > 0 ? (mae / meanAct) * 100 : 0);
  const mapePct = apeCount > 0 ? (apeSum / apeCount) * 100 : null;
  const r2 = ssTot > 1e-6 ? 1 - sqSum / ssTot : 0;
  const skillScore = baselineRmse && baselineRmse > 1e-6 ? 1 - rmse / baselineRmse : null;

  return {
    count: n,
    mae: round(mae, 3),
    rmse: round(rmse, 3),
    nmaePct: round(nmaePct, 2),
    mapePct: mapePct !== null ? round(mapePct, 2) : null,
    r2: round(r2, 4),
    bias: round(bias, 3),
    skillScore: skillScore !== null ? round(skillScore, 4) : null,
  };
}

function buildFeatureVector(row, lag1, lag24, targetType) {
  const d = new Date(row.ts);
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60;
  const hourRad = (2 * Math.PI * hour) / 24;
  const dowRad = (2 * Math.PI * d.getUTCDay()) / 7;
  const irr = Number(row.irradiance_wm2 ?? 0);
  const wind = Number(row.wind_speed_ms ?? 0);
  const windCubed = Math.min(wind, 15) ** 3;
  const temp = Number(row.ambient_temp_c ?? 26);
  const clouds = Number(row.cloud_cover_pct ?? 20);

  if (targetType === 'solar') {
    return [irr, irr * temp * 0.01, clouds, Math.sin(hourRad), Math.cos(hourRad), lag1, lag24];
  }
  if (targetType === 'wind') {
    return [wind, windCubed * 0.001, temp, Math.sin(hourRad), Math.cos(hourRad), lag1, lag24];
  }
  // Load or fleet net demand
  return [temp, Math.sin(hourRad), Math.cos(hourRad), Math.sin(dowRad), Math.cos(dowRad), lag1, lag24];
}

const FEATURE_NAMES = {
  solar: ['Irradiance (W/m²)', 'Irradiance×Temp', 'Cloud Cover (%)', 'sin(Hour)', 'cos(Hour)', 'Lag 1h Power', 'Lag 24h Power'],
  wind: ['Wind Speed (m/s)', 'Wind³ (Cubic)', 'Ambient Temp (°C)', 'sin(Hour)', 'cos(Hour)', 'Lag 1h Power', 'Lag 24h Power'],
  load: ['Ambient Temp (°C)', 'sin(Hour)', 'cos(Hour)', 'sin(DayOfWeek)', 'cos(DayOfWeek)', 'Lag 1h Load', 'Lag 24h Load'],
};

/**
 * Evaluate 4 forecasting models on a strict chronological train/test split (NO random shuffling, NO leakage)
 * and generate a forward horizon forecast using weather inputs when available.
 */
export function runForecastEvaluation(db, { assetId, trainRatio = 0.75, ridgeLambda = 1.5, futureWeather = [] } = {}) {
  const asset = db.prepare('SELECT * FROM assets WHERE id = ?').get(assetId);
  if (!asset) {
    throw new AppError(404, 'ASSET_NOT_FOUND', `Asset ${assetId} not found`);
  }
  if (asset.type === 'battery') {
    throw new AppError(400, 'UNSUPPORTED_ASSET_TYPE', 'Forecasting applies to solar, wind, and load assets.');
  }

  // Group into hourly observations
  const rows = db.prepare(`
    SELECT
      substr(ts, 1, 13) || ':00:00.000Z' AS ts,
      AVG(power_kw) AS power_kw,
      AVG(irradiance_wm2) AS irradiance_wm2,
      AVG(wind_speed_ms) AS wind_speed_ms,
      AVG(ambient_temp_c) AS ambient_temp_c,
      AVG(cloud_cover_pct) AS cloud_cover_pct
    FROM telemetry
    WHERE asset_id = ? AND data_quality != 'invalid'
    GROUP BY substr(ts, 1, 13)
    ORDER BY ts ASC
  `).all(assetId);

  if (rows.length < 72) {
    throw new AppError(400, 'INSUFFICIENT_HISTORY', `Need at least 72 hourly samples for rigorous train/test evaluation (found ${rows.length}).`);
  }

  // Build exact-timestamp-aligned lag dataset (prevents silent lag misalignment across missing hours)
  const byHourMs = new Map();
  for (const r of rows) {
    byHourMs.set(Date.parse(r.ts), r);
  }
  const HOUR_MS = 3_600_000;
  const samples = [];
  let skippedDueToGaps = 0;

  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    const tMs = Date.parse(r.ts);
    const prev1 = byHourMs.get(tMs - HOUR_MS);
    const prev24 = byHourMs.get(tMs - 24 * HOUR_MS);
    if (!prev1 || !prev24) {
      if (i >= 24) skippedDueToGaps += 1;
      continue;
    }
    const lag1 = prev1.power_kw;
    const lag24 = prev24.power_kw;
    let maSum = 0;
    let maCount = 0;
    for (let k = 1; k <= 24; k += 1) {
      const hist = byHourMs.get(tMs - k * HOUR_MS);
      if (hist) {
        maSum += hist.power_kw;
        maCount += 1;
      }
    }
    const ma24 = maCount > 0 ? maSum / maCount : lag24;

    samples.push({
      ts: r.ts,
      y: round(r.power_kw, 3),
      x: buildFeatureVector(r, lag1, lag24, asset.type),
      persistence: lag1,
      seasonalNaive: lag24,
      movingAvg24: ma24,
      raw: r,
    });
  }

  if (samples.length < 40) {
    throw new AppError(400, 'INSUFFICIENT_HISTORY', `Need at least 40 gap-free lag-aligned hourly samples for evaluation (found ${samples.length}, skipped ${skippedDueToGaps} due to gaps).`);
  }

  const boundedRatio = clamp(trainRatio, 0.55, 0.85);
  const splitIdx = Math.floor(samples.length * boundedRatio);
  const train = samples.slice(0, splitIdx);
  const test = samples.slice(splitIdx);

  const model = fitRidgeRegression(
    train.map((s) => s.x),
    train.map((s) => s.y),
    ridgeLambda
  );

  // Compute training residual std/quantiles strictly from train residuals for 90% empirical interval
  const trainErrors = train.map((s) => s.y - clamp(model.predict(s.x), 0, asset.rated_capacity_kw * 1.1));
  trainErrors.sort((a, b) => a - b);
  const q05 = trainErrors[Math.floor(trainErrors.length * 0.05)] ?? -2;
  const q95 = trainErrors[Math.floor(trainErrors.length * 0.95)] ?? 2;

  const actuals = test.map((s) => s.y);
  const cap = asset.rated_capacity_kw;

  const predPersistence = test.map((s) => round(clamp(s.persistence, 0, cap * 1.1), 3));
  const predSeasonal = test.map((s) => round(clamp(s.seasonalNaive, 0, cap * 1.1), 3));
  const predMa24 = test.map((s) => round(clamp(s.movingAvg24, 0, cap * 1.1), 3));
  const predRidge = test.map((s) => {
    let p = model.predict(s.x);
    if (asset.type === 'solar' && Number(s.raw.irradiance_wm2 ?? 0) < 5) p = 0; // Nighttime physical constraint
    return round(clamp(p, 0, cap * 1.05), 3);
  });

  const seasonalMetrics = computeForecastMetrics(actuals, predSeasonal, cap, null);
  const leaderboard = [
    {
      id: 'ridge_weather_lag',
      name: 'Ridge Regression (Weather + Time + Lags)',
      family: 'Supervised ML',
      ...computeForecastMetrics(actuals, predRidge, cap, seasonalMetrics.rmse),
    },
    {
      id: 'seasonal_naive_24h',
      name: 'Seasonal Naive (Same Hour Yesterday)',
      family: 'Baseline',
      ...seasonalMetrics,
      skillScore: 0,
    },
    {
      id: 'persistence_1h',
      name: 'Persistence (Last Hour Value)',
      family: 'Baseline',
      ...computeForecastMetrics(actuals, predPersistence, cap, seasonalMetrics.rmse),
    },
    {
      id: 'moving_avg_24h',
      name: '24-Hour Moving Average',
      family: 'Statistical Baseline',
      ...computeForecastMetrics(actuals, predMa24, cap, seasonalMetrics.rmse),
    },
  ].sort((a, b) => a.rmse - b.rmse);

  const featureNames = FEATURE_NAMES[asset.type] || FEATURE_NAMES.load;
  const coefficients = featureNames.map((name, idx) => ({
    feature: name,
    standardizedWeight: round(model.weights[idx], 3),
  }));

  // Return last 120 test hours for crisp inspection
  const testViewStart = Math.max(0, test.length - 120);
  const backtestSeries = test.slice(testViewStart).map((s, offset) => {
    const idx = testViewStart + offset;
    const pred = predRidge[idx];
    return {
      ts: s.ts,
      actualKw: s.y,
      ridgeKw: pred,
      seasonalNaiveKw: predSeasonal[idx],
      residualKw: round(s.y - pred, 3),
      lowerKw: round(clamp(pred + q05, 0, cap * 1.1), 2),
      upperKw: round(clamp(pred + q95, 0, cap * 1.1), 2),
      irradianceWm2: round(s.raw.irradiance_wm2 ?? 0, 1),
      windSpeedMs: round(s.raw.wind_speed_ms ?? 0, 2),
    };
  });

  // Generate forward 24h forecast recursively using exact timestamp-aligned lags
  const knownPowerByMs = new Map();
  for (const r of rows) {
    knownPowerByMs.set(Date.parse(r.ts), r.power_kw);
  }
  const forwardHorizon = [];
  const weatherSlice = futureWeather.slice(0, 24);
  const lastHistMs = Date.parse(rows[rows.length - 1].ts);
  for (let h = 0; h < weatherSlice.length; h += 1) {
    const w = weatherSlice[h];
    const targetMs = Date.parse(w.ts);
    const lag1 = knownPowerByMs.get(targetMs - HOUR_MS) ?? knownPowerByMs.get(lastHistMs) ?? 0;
    const lag24 = knownPowerByMs.get(targetMs - 24 * HOUR_MS) ?? lag1;
    const wIrr = Number.isFinite(w.irradianceWm2) ? w.irradianceWm2 : null;
    const wWind = Number.isFinite(w.windSpeedMs) ? w.windSpeedMs : null;
    const wTemp = Number.isFinite(w.ambientTempC) ? w.ambientTempC : null;
    const wCloud = Number.isFinite(w.cloudCoverPct) ? w.cloudCoverPct : null;
    const x = buildFeatureVector(
      {
        ts: w.ts,
        irradiance_wm2: wIrr,
        wind_speed_ms: wWind,
        ambient_temp_c: wTemp,
        cloud_cover_pct: wCloud,
      },
      lag1,
      lag24,
      asset.type
    );
    let pred = model.predict(x);
    let physicsRef = null;
    if (asset.type === 'solar' && wIrr !== null) {
      physicsRef = computeSolarPowerKw({ ratedCapacityKw: cap, irradianceWm2: wIrr, ambientTempC: wTemp ?? 25 }).powerKw;
      if (wIrr < 5) pred = 0;
    } else if (asset.type === 'wind' && wWind !== null) {
      physicsRef = computeWindPowerKw({ ratedCapacityKw: cap, windSpeedMs: wWind, ambientTempC: wTemp ?? 25 }).powerKw;
    }
    pred = round(clamp(pred, 0, cap * 1.05), 2);
    knownPowerByMs.set(targetMs, pred);
    forwardHorizon.push({
      ts: w.ts,
      predictedKw: pred,
      physicsRefKw: physicsRef,
      lowerKw: round(clamp(pred + q05, 0, cap * 1.1), 2),
      upperKw: round(clamp(pred + q95, 0, cap * 1.1), 2),
      irradianceWm2: wIrr !== null ? round(wIrr, 1) : null,
      windSpeedMs: wWind !== null ? round(wWind, 2) : null,
      ambientTempC: wTemp !== null ? round(wTemp, 1) : null,
    });
  }

  return {
    assetId: asset.id,
    assetName: asset.name,
    assetType: asset.type,
    ratedCapacityKw: cap,
    split: {
      strategy: 'chronological_no_shuffle',
      trainRatio: round(boundedRatio, 2),
      trainSamples: train.length,
      testSamples: test.length,
      skippedDueToGaps,
      trainRange: { from: train[0].ts, to: train[train.length - 1].ts },
      testRange: { from: test[0].ts, to: test[test.length - 1].ts },
      ridgeLambda,
      predictionInterval: { level: '90% empirical (train residuals)', q05: round(q05, 2), q95: round(q95, 2) },
    },
    leaderboard,
    bestModel: leaderboard[0],
    featureCoefficients: coefficients,
    backtestSeries,
    forwardHorizon,
    limitations: [
      'Ridge Regression assumes linear relationships in standardized feature space; extreme weather spikes or abrupt faults degrade accuracy.',
      'Prediction intervals are estimated empirically from training residuals and may under-cover during sudden regime shifts or unscheduled inverter outages.',
      'MAPE is computed only on intervals where actual output exceeds 8% of rated capacity to avoid division-by-zero distortion at night (use nMAE% for full-day solar comparison).',
      'Current historical series is physics-simulated IoT telemetry; import real SCADA/inverter CSV data via Assets → Ingest Data to benchmark against field sensors.',
    ],
  };
}
