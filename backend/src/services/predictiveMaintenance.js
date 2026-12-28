/**
 * GridLens Phase 8 — Predictive Maintenance & Multi-Asset Operational Intelligence.
 *
 * SCIENTIFIC HONESTY BOUNDARY:
 *  - Computes evidence-based ANOMALY DETECTION, DEGRADATION TREND, and MAINTENANCE RISK SCORING
 *    from telemetry, weather covariates, and fault history.
 *  - Explicitly NOT a verified physical failure-time predictor (`isVerifiedFailurePrediction: false`).
 *  - Never modifies live telemetry, faults, dispatch, or physical hardware.
 */

import { clamp, round } from './physics.js';
import { listAssets, queryTelemetry } from './telemetry.js';

function mean(arr) {
  return arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : 0;
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
}

function mad(arr, med = median(arr)) {
  if (!arr.length) return 0;
  return median(arr.map((x) => Math.abs(x - med)));
}

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 6 || n !== ys.length) return null;
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const den = Math.sqrt(dx2 * dy2);
  return den > 1e-12 ? round(num / den, 4) : null;
}

/**
 * Normal CDF approximation (Abramowitz & Stegun) for two-sided Mann-Kendall p-value.
 */
function normalCdf(z) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/**
 * Detect monotonic degradation/drift trend via OLS slope + Mann-Kendall significance test.
 * Downsamples cleanly if n > 240 so complexity stays bounded and fast in production.
 */
export function detectDegradationTrend(values) {
  const clean = values.filter((v) => Number.isFinite(v));
  const nRaw = clean.length;
  if (nRaw < 16) {
    return { sufficientData: false, samples: nRaw, slopePerStep: null, totalChange: null, mannKendallZ: null, pValue: null, direction: 'insufficient_data', significant: false };
  }
  const stride = nRaw > 200 ? Math.ceil(nRaw / 200) : 1;
  const y = [];
  for (let i = 0; i < nRaw; i += stride) y.push(clean[i]);
  const n = y.length;

  // OLS slope per original sample step
  const mx = (n - 1) / 2;
  const my = mean(y);
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i += 1) {
    num += (i - mx) * (y[i] - my);
    den += (i - mx) ** 2;
  }
  const slopeDown = den > 1e-12 ? num / den : 0;
  const slopePerStep = slopeDown / stride;
  const totalChange = slopeDown * (n - 1);

  // Mann-Kendall S statistic
  let S = 0;
  for (let i = 0; i < n - 1; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const d = y[j] - y[i];
      if (d > 1e-9) S += 1;
      else if (d < -1e-9) S -= 1;
    }
  }
  const varS = (n * (n - 1) * (2 * n + 5)) / 18;
  const z = varS > 0 ? (S > 0 ? (S - 1) / Math.sqrt(varS) : S < 0 ? (S + 1) / Math.sqrt(varS) : 0) : 0;
  const pValue = round(2 * (1 - normalCdf(Math.abs(z))), 5);
  const significant = pValue < 0.05;
  const direction = !significant ? 'stable' : z < 0 ? 'declining' : 'increasing';

  return {
    sufficientData: true,
    samples: nRaw,
    slopePerStep: round(slopePerStep, 5),
    totalChange: round(totalChange, 3),
    mannKendallZ: round(z, 3),
    pValue,
    direction,
    significant,
  };
}

/**
 * Real-world wind turbine SCADA anomaly & predictive-maintenance analyzer.
 * Uses empirical wind-speed-binned power-curve median/MAD + nacelle thermal rise
 * (`nacelle_temp_c - ambient_temp_c`) + pitch angle anomalies.
 * Evaluates precision/recall honestly against recorded SCADA `stop_events`!
 */
export function analyzeWindScadaHealth(rows, { ratedPowerKw = 2050, trainRatio = 0.5 } = {}) {
  const valid = rows.filter(
    (r) => r.isComplete && Number.isFinite(r.powerKw) && Number.isFinite(r.windMs)
  );
  if (valid.length < 200) {
    return { sufficientData: false, samples: valid.length };
  }

  // Fit power-curve bins & thermal-rise baseline strictly on chronological first half
  const splitIdx = Math.floor(valid.length * clamp(trainRatio, 0.3, 0.75));
  const train = valid.slice(0, splitIdx);
  const evalRows = valid.slice(splitIdx);

  const bins = new Map();
  const thermalTrain = [];
  for (const r of train) {
    if (r.isStopHour) continue;
    const b = Math.floor(clamp(r.windMs, 0, 28));
    if (!bins.has(b)) bins.set(b, []);
    bins.get(b).push(r.powerKw);
    if (Number.isFinite(r.nacelleTempC) && Number.isFinite(r.ambientTempC) && r.windMs >= 4) {
      thermalTrain.push(r.nacelleTempC - r.ambientTempC);
    }
  }

  const curve = new Map();
  for (const [b, arr] of bins.entries()) {
    if (arr.length < 10) continue;
    const med = median(arr);
    const scale = Math.max(mad(arr, med) * 1.4826, ratedPowerKw * 0.04);
    curve.set(b, { med, scale });
  }

  const thMed = median(thermalTrain);
  const thScale = Math.max(mad(thermalTrain, thMed) * 1.4826, 1.5);

  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let underperfAnomalies = 0;
  let thermalAnomalies = 0;
  let pitchAnomalies = 0;
  const residualTrendSeries = [];
  const thermalTrendSeries = [];
  const topAnomalies = [];

  for (const r of evalRows) {
    const b = Math.floor(clamp(r.windMs, 0, 28));
    const ref = curve.get(b);
    let powerZ = 0;
    let thermZ = 0;
    let flags = [];

    if (ref && r.windMs >= 4.0) {
      const resid = r.powerKw - ref.med; // negative => underperforming
      powerZ = resid / ref.scale;
      if (!r.isStopHour) residualTrendSeries.push(resid);
      if (powerZ <= -3.0) {
        underperfAnomalies += 1;
        flags.push('power_curve_deficit');
      }
    }

    if (Number.isFinite(r.nacelleTempC) && Number.isFinite(r.ambientTempC) && r.windMs >= 4.0) {
      const rise = r.nacelleTempC - r.ambientTempC;
      thermZ = (rise - thMed) / thScale;
      thermalTrendSeries.push(rise);
      if (thermZ >= 3.5) {
        thermalAnomalies += 1;
        flags.push('nacelle_thermal_rise');
      }
    }

    // Abnormal feathering/pitching in moderate wind below rated output
    if (Number.isFinite(r.pitchDeg) && r.windMs >= 5 && r.windMs <= 11 && r.pitchDeg >= 10 && r.powerKw < ratedPowerKw * 0.4) {
      pitchAnomalies += 1;
      flags.push('abnormal_pitch_feather');
    }

    const predictedAnomaly = flags.length > 0;
    const actualStop = Boolean(r.isStopHour || (r.stopEvents || 0) > 0);
    if (predictedAnomaly && actualStop) tp += 1;
    else if (predictedAnomaly && !actualStop) fp += 1;
    else if (!predictedAnomaly && actualStop) fn += 1;
    else tn += 1;

    if (predictedAnomaly && topAnomalies.length < 10) {
      topAnomalies.push({
        ts: r.ts,
        windMs: round(r.windMs, 2),
        powerKw: round(r.powerKw, 1),
        expectedKw: ref ? round(ref.med, 1) : null,
        powerZ: round(powerZ, 2),
        nacelleRiseZ: round(thermZ, 2),
        flags,
        actualStop,
      });
    }
  }

  const precision = tp + fp > 0 ? round(tp / (tp + fp), 4) : null;
  const recall = tp + fn > 0 ? round(tp / (tp + fn), 4) : null;
  const f1 = precision !== null && recall !== null && precision + recall > 0
    ? round((2 * precision * recall) / (precision + recall), 4)
    : null;

  return {
    sufficientData: true,
    isVerifiedFailurePrediction: false,
    classification: 'anomaly_detection_against_scada_stops',
    trainSamples: train.length,
    evalSamples: evalRows.length,
    evalFromUtc: evalRows[0].ts,
    evalToUtc: evalRows[evalRows.length - 1].ts,
    baselineNacelleRiseC: round(thMed, 2),
    anomalyCounts: {
      underperfAnomalies,
      thermalAnomalies,
      pitchAnomalies,
      totalFlaggedHours: tp + fp,
      recordedStopHours: tp + fn,
    },
    stopEventAlignment: { tp, fp, fn, tn, precision, recall, f1 },
    residualDegradationTrend: detectDegradationTrend(residualTrendSeries),
    nacelleThermalTrend: detectDegradationTrend(thermalTrendSeries),
    sampleFlaggedEvents: topAnomalies,
    honestNote: 'High false-positive count vs stop hours reflects partial derates, curtailment, and yaw/icing losses that do not trigger full turbine stops — NOT confirmed mechanical failures.',
  };
}

function riskTierFromScore(score) {
  if (score >= 70) return 'high';
  if (score >= 45) return 'elevated';
  if (score >= 25) return 'moderate';
  return 'low';
}

/**
 * Evaluate fleet-wide predictive maintenance risk & explainable indicators from SQLite.
 * Strictly advisory (`isVerifiedFailurePrediction: false`).
 */
export function assessFleetPredictiveMaintenance(db, { windowHours = 168 } = {}) {
  const assets = listAssets(db);
  const assessments = [];

  for (const asset of assets) {
    const rows = queryTelemetry(db, { assetId: asset.id, limit: Math.min(720, Math.max(48, windowHours)) });
    const faults = db.prepare(
      'SELECT severity, status, fault_type, ts FROM faults WHERE asset_id = ? ORDER BY ts DESC LIMIT 100'
    ).all(asset.id);
    const openFaults = faults.filter((f) => f.status === 'open');
    const openCritical = openFaults.filter((f) => f.severity === 'critical').length;
    const openWarning = openFaults.filter((f) => f.severity === 'warning').length;

    const validRows = rows.filter((r) => r.data_quality !== 'invalid' && Number.isFinite(Number(r.power_kw)));
    const sourceSet = [...new Set(rows.map((r) => r.source))];
    const provenance = sourceSet.length ? sourceSet : ['unavailable'];

    // Performance residual stream (observed - expected) during active operation
    const activeResiduals = [];
    const ratios = [];
    const temps = [];
    const lowSocCount = [];
    let sensorSuspectCount = 0;
    for (const r of rows) {
      if (r.data_quality === 'suspect' || r.data_quality === 'invalid') sensorSuspectCount += 1;
      const p = Number(r.power_kw);
      const exp = Number(r.expected_power_kw);
      if (Number.isFinite(p) && Number.isFinite(exp) && exp > Math.max(2, asset.rated_capacity_kw * 0.1)) {
        activeResiduals.push(p - exp);
        ratios.push(p / exp);
      }
      if (Number.isFinite(Number(r.temperature_c))) temps.push(Number(r.temperature_c));
      if (asset.type === 'battery' && Number.isFinite(Number(r.soc_pct)) && Number(r.soc_pct) < 20) {
        lowSocCount.push(Number(r.soc_pct));
      }
    }

    // Robust MAD z-score anomaly count on residuals
    let madAnomalies = 0;
    let maxAbsZ = 0;
    if (activeResiduals.length >= 12) {
      const med = median(activeResiduals);
      const scale = Math.max(mad(activeResiduals, med) * 1.4826, asset.rated_capacity_kw * 0.03);
      for (const e of activeResiduals) {
        const z = Math.abs((e - med) / scale);
        if (z > maxAbsZ) maxAbsZ = z;
        if (z >= 3.0) madAnomalies += 1;
      }
    }

    const perfTrend = detectDegradationTrend(ratios);
    const thermalTrend = detectDegradationTrend(temps);

    // Explainable risk components (sum capped at 100)
    const faultScore = clamp(openCritical * 18 + openWarning * 6, 0, 45);
    const anomalyRate = activeResiduals.length ? madAnomalies / activeResiduals.length : 0;
    const anomalyScore = clamp(anomalyRate * 250, 0, 25);
    const trendScore = perfTrend.significant && perfTrend.direction === 'declining' ? 15 : (thermalTrend.significant && thermalTrend.direction === 'increasing' && asset.type === 'battery' ? 12 : 0);
    const qualityScore = rows.length ? clamp((sensorSuspectCount / rows.length) * 100, 0, 10) : 0;
    const stressScore = asset.type === 'battery'
      ? clamp((lowSocCount.length / Math.max(1, rows.length)) * 40 + (temps.length && Math.max(...temps) >= 40 ? 8 : 0), 0, 15)
      : 0;

    const riskScore = round(clamp(faultScore + anomalyScore + trendScore + qualityScore + stressScore, 0, 100), 1);
    const riskTier = riskTierFromScore(riskScore);

    const factors = [];
    if (openCritical > 0) factors.push(`${openCritical} open critical fault(s)`);
    if (openWarning > 0) factors.push(`${openWarning} open warning fault(s)`);
    if (madAnomalies > 0) factors.push(`${madAnomalies} residual MAD outlier(s) (max |z|=${round(maxAbsZ, 2)})`);
    if (perfTrend.significant && perfTrend.direction === 'declining') factors.push(`Significant declining performance ratio (MK Z=${perfTrend.mannKendallZ}, p=${perfTrend.pValue})`);
    if (thermalTrend.significant && thermalTrend.direction === 'increasing' && asset.type === 'battery') factors.push(`Rising battery cell temperature trend (MK Z=${thermalTrend.mannKendallZ}, p=${thermalTrend.pValue})`);
    if (sensorSuspectCount > 0) factors.push(`${sensorSuspectCount} suspect/invalid sensor reading(s)`);
    if (!factors.length) factors.push('No abnormal degradation or critical fault indicators in window');

    let recommendation = 'Continue standard periodic monitoring.';
    if (riskTier === 'high') {
      recommendation = asset.type === 'solar'
        ? 'Prioritize inverter/string inspection, IR thermography, and soiling wash check.'
        : asset.type === 'wind'
          ? 'Schedule yaw/pitch inspection, anemometer check, and SCADA stop-log review.'
          : asset.type === 'battery'
            ? 'Inspect BMS thermal management, cell balancing, and restrict deep discharge cycles.'
            : 'Audit feeder balance, breaker thermal limits, and peak-shaving settings.';
    } else if (riskTier === 'elevated' || riskTier === 'moderate') {
      recommendation = 'Review flagged residual anomalies and schedule preventive inspection during next low-generation window.';
    }

    assessments.push({
      assetId: asset.id,
      name: asset.name,
      type: asset.type,
      ratedCapacityKw: asset.rated_capacity_kw,
      provenance,
      isSimulatedDemo: provenance.every((p) => p === 'simulated_iot' || p === 'unavailable'),
      isVerifiedFailurePrediction: false,
      samplesEvaluated: validRows.length,
      riskScore,
      riskTier,
      components: {
        faultScore: round(faultScore, 1),
        anomalyScore: round(anomalyScore, 1),
        trendScore: round(trendScore, 1),
        qualityScore: round(qualityScore, 1),
        stressScore: round(stressScore, 1),
      },
      indicators: {
        openCritical,
        openWarning,
        madOutlierCount: madAnomalies,
        maxAbsResidualZ: round(maxAbsZ, 2),
        sensorSuspectCount,
        meanPerformanceRatio: ratios.length ? round(mean(ratios), 3) : null,
        performanceTrend: perfTrend,
        thermalTrend,
      },
      explainableFactors: factors,
      recommendation,
    });
  }

  assessments.sort((a, b) => b.riskScore - a.riskScore);
  return {
    advisoryOnly: true,
    isVerifiedFailurePrediction: false,
    method: 'MAD residual outliers + OLS/Mann-Kendall degradation trend + weighted fault/stress risk score (0-100)',
    disclaimer: 'Anomaly detection and risk scoring ONLY — NOT verified failure-time prediction. Telemetry on default deployments is simulated_iot demonstration data.',
    windowHours,
    highestRiskAsset: assessments[0]?.assetId || null,
    assessments,
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Multi-asset cross-correlation & operational complementarity intelligence.
 * Correlates aligned solar, wind, battery, load, irradiance, and wind-speed telemetry.
 */
export function computeMultiAssetIntelligence(db, { windowHours = 168 } = {}) {
  const assets = listAssets(db);
  const byTs = new Map();
  for (const a of assets) {
    const rows = queryTelemetry(db, { assetId: a.id, limit: Math.min(720, Math.max(48, windowHours)) });
    for (const r of rows) {
      const k = r.ts.slice(0, 16); // align to minute bucket
      if (!byTs.has(k)) byTs.set(k, { ts: r.ts, vals: {}, irr: null, windMs: null });
      const slot = byTs.get(k);
      if (Number.isFinite(Number(r.power_kw))) slot.vals[a.id] = Number(r.power_kw);
      if (Number.isFinite(Number(r.irradiance_wm2)) && Number(r.irradiance_wm2) >= 0) slot.irr = Number(r.irradiance_wm2);
      if (Number.isFinite(Number(r.wind_speed_ms)) && Number(r.wind_speed_ms) >= 0) slot.windMs = Number(r.wind_speed_ms);
    }
  }
  const slots = [...byTs.values()].sort((a, b) => a.ts.localeCompare(b.ts));

  const pairCorr = (getA, getB) => {
    const xs = [];
    const ys = [];
    for (const s of slots) {
      const x = getA(s);
      const y = getB(s);
      if (Number.isFinite(x) && Number.isFinite(y)) { xs.push(x); ys.push(y); }
    }
    return { r: pearson(xs, ys), samples: xs.length };
  };

  const solarAssets = assets.filter((a) => a.type === 'solar');
  const windAssets = assets.filter((a) => a.type === 'wind');
  const battAssets = assets.filter((a) => a.type === 'battery');
  const loadAssets = assets.filter((a) => a.type === 'load');

  const solarTotal = (s) => {
    let sum = 0; let ok = false;
    for (const a of solarAssets) if (Number.isFinite(s.vals[a.id])) { sum += s.vals[a.id]; ok = true; }
    return ok ? sum : NaN;
  };
  const windTotal = (s) => {
    let sum = 0; let ok = false;
    for (const a of windAssets) if (Number.isFinite(s.vals[a.id])) { sum += s.vals[a.id]; ok = true; }
    return ok ? sum : NaN;
  };
  const loadTotal = (s) => {
    let sum = 0; let ok = false;
    for (const a of loadAssets) if (Number.isFinite(s.vals[a.id])) { sum += s.vals[a.id]; ok = true; }
    return ok ? sum : NaN;
  };

  const solarWind = pairCorr(solarTotal, windTotal);
  const solarLoad = pairCorr(solarTotal, loadTotal);
  const windLoad = pairCorr(windTotal, loadTotal);
  const solarIrr = pairCorr(solarTotal, (s) => s.irr ?? NaN);
  const windSpd = pairCorr(windTotal, (s) => s.windMs ?? NaN);

  // PV peer consistency check (separates single-array fault/soiling from shared cloud cover!)
  let pvPeerDivergence = null;
  if (solarAssets.length >= 2) {
    const a1 = solarAssets[0];
    const a2 = solarAssets[1];
    const diffs = [];
    for (const s of slots) {
      const p1 = s.vals[a1.id];
      const p2 = s.vals[a2.id];
      if (Number.isFinite(p1) && Number.isFinite(p2) && (p1 > a1.rated_capacity_kw * 0.1 || p2 > a2.rated_capacity_kw * 0.1)) {
        const cf1 = p1 / a1.rated_capacity_kw;
        const cf2 = p2 / a2.rated_capacity_kw;
        diffs.push(cf1 - cf2);
      }
    }
    const peerCorr = pairCorr((s) => s.vals[a1.id], (s) => s.vals[a2.id]);
    const meanCfDiff = diffs.length ? round(mean(diffs), 4) : null;
    pvPeerDivergence = {
      assetA: a1.id,
      assetB: a2.id,
      correlation: peerCorr.r,
      meanCapacityFactorDiff: meanCfDiff,
      divergent: meanCfDiff !== null && Math.abs(meanCfDiff) >= 0.08,
      interpretation: meanCfDiff === null
        ? 'Insufficient daylight samples'
        : Math.abs(meanCfDiff) >= 0.08
          ? `Localized array divergence (${meanCfDiff > 0 ? a2.id : a1.id} trails by ${round(Math.abs(meanCfDiff) * 100, 1)}% CF) — inspect array-specific soiling/inverter rather than weather.`
          : 'Arrays track closely under shared irradiance (no localized divergence).',
    };
  }

  // Recent fault clustering (count of distinct assets with open faults)
  const faultClusters = db.prepare(`
    SELECT substr(ts, 1, 10) AS day, COUNT(DISTINCT asset_id) AS assets_affected, COUNT(*) AS fault_count
    FROM faults WHERE status = 'open'
    GROUP BY day ORDER BY day DESC LIMIT 7
  `).all();

  const insights = [];
  if (solarWind.r !== null) {
    const comp = round(1 - solarWind.r, 3);
    insights.push(solarWind.r < 0.1
      ? `Strong solar–wind complementarity (r=${solarWind.r}, complementarity=${comp}): wind partially offsets low-solar hours.`
      : `Moderate solar–wind overlap (r=${solarWind.r}): storage buffering matters most during evening ramps.`);
  }
  if (pvPeerDivergence) insights.push(pvPeerDivergence.interpretation);
  if (faultClusters.some((c) => c.assets_affected >= 2)) {
    insights.push('Multi-asset fault clustering detected on open alerts — check common site conditions (grid/weather) before dispatching isolated repairs.');
  }

  return {
    advisoryOnly: true,
    alignedTimestamps: slots.length,
    correlations: {
      solarVsWind: solarWind,
      solarVsLoad: solarLoad,
      windVsLoad: windLoad,
      solarVsIrradiance: solarIrr,
      windVsWindSpeed: windSpd,
    },
    complementarityIndex: solarWind.r !== null ? round(clamp(1 - solarWind.r, 0, 2), 3) : null,
    pvPeerDivergence,
    batteryAssets: battAssets.map((a) => a.id),
    faultClustersByDay: faultClusters,
    insights,
    generatedAt: new Date().toISOString(),
  };
}
