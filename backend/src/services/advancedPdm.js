/**
 * GridLens Phase 8C (Track A) — Advanced Multi-Signal Wind SCADA Predictive Maintenance
 * & Sensor-Health Intelligence.
 *
 * Addresses Phase 8's recall gap (94.4% precision / 32.1% recall vs Kelmarsh stop_events):
 *  - Adds rotor-stall detection (`windMs >= 3.5 && rotorRpm < 2.0`),
 *    windy-zero-output detection (`windMs >= 3.5 && powerKw <= 5`),
 *    and expanded pitch-feathering anomaly rules alongside power-curve MAD deficit
 *    and nacelle thermal-rise z-scores.
 *  - Evaluates 3 explicit operating modes against real recorded SCADA stop events:
 *      1. `high_precision` (power-curve deficit + thermal/pitch; minimizes false alarms)
 *      2. `balanced_f1`    (adds rotor stall & windy zero-output!)
 *      3. `sensor_health`  (frozen/stuck anemometer, stuck power, dropout & warning rates)
 *
 * Scientific honesty boundary:
 *  - Strictly `isVerifiedFailurePrediction: false` — detects operational anomalies,
 *    derates, stop states, and sensor health issues, NOT physical time-to-failure.
 */

import { clamp, round } from './physics.js';
import { detectDegradationTrend } from './predictiveMaintenance.js';

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
}

function mad(arr, med = median(arr)) {
  return arr.length ? median(arr.map((x) => Math.abs(x - med))) : 0;
}

function scoreBinary(tp, fp, fn, tn) {
  const precision = tp + fp > 0 ? round(tp / (tp + fp), 4) : null;
  const recall = tp + fn > 0 ? round(tp / (tp + fn), 4) : null;
  const f1 = precision !== null && recall !== null && precision + recall > 0
    ? round((2 * precision * recall) / (precision + recall), 4)
    : null;
  const fpr = fp + tn > 0 ? round(fp / (fp + tn), 5) : null;
  return { tp, fp, fn, tn, precision, recall, f1, fpr };
}

/**
 * Evaluate multi-signal wind SCADA anomaly detection, stop-event alignment,
 * degradation trends, and sensor health strictly out-of-sample (chronological split).
 */
export function analyzeAdvancedWindScadaPdm(rows, { ratedPowerKw = 2050, trainRatio = 0.5 } = {}) {
  const valid = rows.filter(
    (r) => r.isComplete && Number.isFinite(r.powerKw) && Number.isFinite(r.windMs)
  );
  if (valid.length < 200) {
    return { sufficientData: false, samples: valid.length };
  }

  const splitIdx = Math.floor(valid.length * clamp(trainRatio, 0.3, 0.75));
  const train = valid.slice(0, splitIdx);
  const evalRows = valid.slice(splitIdx);

  // Fit power-curve median/MAD & nacelle thermal rise strictly on non-stop training rows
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

  const cm = {
    high_precision: { tp: 0, fp: 0, fn: 0, tn: 0 },
    balanced_fusion: { tp: 0, fp: 0, fn: 0, tn: 0 },
    rotor_stall_only: { tp: 0, fp: 0, fn: 0, tn: 0 },
    windy_zero_only: { tp: 0, fp: 0, fn: 0, tn: 0 },
    pitch_feather_only: { tp: 0, fp: 0, fn: 0, tn: 0 },
  };

  let stuckWindCount = 0;
  let stuckPowerCount = 0;
  let prevWind = null;
  let prevPower = null;
  let windSameRun = 0;
  let powerSameRun = 0;
  let warningHours = 0;
  let missingSampleHours = 0;
  const residualSeries = [];
  const thermalSeries = [];
  const sampleEvents = [];

  for (const r of evalRows) {
    // Sensor-health checks
    if (prevWind !== null && Math.abs(r.windMs - prevWind) < 1e-4 && r.windMs > 0.5) {
      windSameRun += 1;
      if (windSameRun >= 3) stuckWindCount += 1;
    } else windSameRun = 0;
    prevWind = r.windMs;

    if (prevPower !== null && Math.abs(r.powerKw - prevPower) < 1e-4 && r.powerKw > 10) {
      powerSameRun += 1;
      if (powerSameRun >= 3) stuckPowerCount += 1;
    } else powerSameRun = 0;
    prevPower = r.powerKw;

    if ((r.warningEvents || 0) > 0) warningHours += 1;
    if (Number.isFinite(r.validSamples) && Number.isFinite(r.expectedSamples) && r.validSamples < r.expectedSamples) {
      missingSampleHours += 1;
    }

    const b = Math.floor(clamp(r.windMs, 0, 28));
    const ref = curve.get(b);
    const powerDeficit = Boolean(ref && r.windMs >= 4.0 && (r.powerKw - ref.med) / ref.scale <= -3.0);
    if (ref && r.windMs >= 4.0 && !r.isStopHour) residualSeries.push(r.powerKw - ref.med);

    let thermalSpike = false;
    if (Number.isFinite(r.nacelleTempC) && Number.isFinite(r.ambientTempC) && r.windMs >= 4.0) {
      const rise = r.nacelleTempC - r.ambientTempC;
      thermalSeries.push(rise);
      thermalSpike = (rise - thMed) / thScale >= 3.5;
    }

    const pitchFeather = Boolean(
      Number.isFinite(r.pitchDeg) && r.windMs >= 3.5 && r.windMs <= 11.5 && r.pitchDeg >= 10 && r.powerKw < ratedPowerKw * 0.45
    );
    const rotorStall = Boolean(
      Number.isFinite(r.rotorRpm) && r.windMs >= 3.5 && r.rotorRpm < 2.0
    );
    const windyZero = Boolean(r.windMs >= 3.5 && r.powerKw <= 5.0);

    const highPrec = powerDeficit || thermalSpike || pitchFeather;
    const balanced = highPrec || rotorStall || windyZero;
    const actualStop = Boolean(r.isStopHour || (r.stopEvents || 0) > 0);

    const tally = (key, pred) => {
      if (pred && actualStop) cm[key].tp += 1;
      else if (pred && !actualStop) cm[key].fp += 1;
      else if (!pred && actualStop) cm[key].fn += 1;
      else cm[key].tn += 1;
    };
    tally('high_precision', highPrec);
    tally('balanced_fusion', balanced);
    tally('rotor_stall_only', rotorStall);
    tally('windy_zero_only', windyZero);
    tally('pitch_feather_only', pitchFeather);

    if (balanced && sampleEvents.length < 10) {
      const triggers = [];
      if (powerDeficit) triggers.push('power_curve_deficit');
      if (thermalSpike) triggers.push('nacelle_thermal_rise');
      if (pitchFeather) triggers.push('pitch_feathering');
      if (rotorStall) triggers.push('rotor_stall');
      if (windyZero) triggers.push('windy_zero_output');
      sampleEvents.push({
        ts: r.ts,
        windMs: round(r.windMs, 2),
        powerKw: round(r.powerKw, 1),
        rotorRpm: Number.isFinite(r.rotorRpm) ? round(r.rotorRpm, 2) : null,
        pitchDeg: Number.isFinite(r.pitchDeg) ? round(r.pitchDeg, 2) : null,
        triggers,
        actualStop,
      });
    }
  }

  const metricsByMode = Object.fromEntries(
    Object.entries(cm).map(([k, v]) => [k, scoreBinary(v.tp, v.fp, v.fn, v.tn)])
  );

  const residualTrend = detectDegradationTrend(residualSeries);
  const thermalTrend = detectDegradationTrend(thermalSeries);
  const sensorHealthScore = round(
    clamp(100 - (stuckWindCount * 8 + stuckPowerCount * 8 + (missingSampleHours / evalRows.length) * 100), 0, 100),
    1
  );

  const recommendations = [];
  if (metricsByMode.balanced_fusion.tp > 0) {
    recommendations.push(
      `Balanced fusion aligned ${metricsByMode.balanced_fusion.tp}/${cm.balanced_fusion.tp + cm.balanced_fusion.fn} real stop hours (precision ${round(metricsByMode.balanced_fusion.precision * 100, 1)}%, recall ${round(metricsByMode.balanced_fusion.recall * 100, 1)}%, FPR ${round(metricsByMode.balanced_fusion.fpr * 100, 2)}%).`
    );
  }
  if (stuckWindCount > 0 || stuckPowerCount > 0) {
    recommendations.push(`Check SCADA polling/transducer calibration: ${stuckWindCount} stuck-wind and ${stuckPowerCount} stuck-power intervals detected.`);
  }
  if (thermalTrend.significant && thermalTrend.direction === 'increasing') {
    recommendations.push(`Rising nacelle thermal rise detected (MK Z=${thermalTrend.mannKendallZ}, p=${thermalTrend.pValue}) — schedule cooling/bearing inspection.`);
  } else {
    recommendations.push(`Nacelle thermal rise remains statistically stable (Δ=${thermalTrend.totalChange}°C, p=${thermalTrend.pValue}).`);
  }

  return {
    sufficientData: true,
    isVerifiedFailurePrediction: false,
    classification: 'multi_signal_scada_anomaly_and_sensor_health',
    trainSamples: train.length,
    evalSamples: evalRows.length,
    evalFromUtc: evalRows[0].ts,
    evalToUtc: evalRows[evalRows.length - 1].ts,
    baselineNacelleRiseC: round(thMed, 2),
    metricsByMode,
    sensorHealth: {
      healthScore: sensorHealthScore,
      stuckAnemometerHours: stuckWindCount,
      stuckPowerHours: stuckPowerCount,
      partialSampleHours: missingSampleHours,
      warningEventHours: warningHours,
      partialSampleRatePct: round((missingSampleHours / evalRows.length) * 100, 2),
    },
    degradationTrends: {
      powerCurveResidual: residualTrend,
      nacelleThermalRise: thermalTrend,
    },
    recommendations,
    sampleEvents,
    honestNote: 'Validates anomaly detection against recorded SCADA stop events on a single turbine (Kelmarsh WT1 2017). Does NOT claim verified mechanical failure-time prediction.',
  };
}
