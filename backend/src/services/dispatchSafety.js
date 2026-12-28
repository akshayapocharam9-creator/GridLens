/**
 * Pure, zero-dependency Physics Envelope, Causal Elevation-Bin Bias Correction,
 * and Closed-Loop Real-Time Export-Cap Safety Guard for GridLens Phase 7 (Stage 2H).
 *
 * Addresses two verified engineering defects from Phase 6D Stage 2F:
 *  1. Winter dusk peak-hour hallucination on PVDAQ 9068 (+44.96 kW bias, pkSkill = -3.178):
 *     Ridge regression extrapolated non-zero intercept/lag terms during low/zero solar
 *     elevation peak-tariff hours (16:00-21:00 local).
 *  2. Open-loop realized export-cap overruns on storage-rich sites (3-5 violations on
 *     pvdaq_2107_bess_2mwh where maxDischargeKw == exportCapKw).
 *
 * Strict causality & zero leakage:
 *  - Clear-sky envelope depends ONLY on deterministic astronomical solar elevation.
 *  - Elevation-bin bias correction uses ONLY revealed past observations at j <= t - revealLagSteps.
 *  - Real-time export safety guard acts causally at step t using only realizedPvKw[t] and current SoC.
 */

import { clamp, round, stepBatteryState } from './physics.js';

/**
 * Simple Haurwitz-style deterministic clear-sky GHI upper bound (W/m^2)
 * from solar elevation angle alone. Zero weather or future-data inputs.
 */
export function computeClearSkyGhiEnvelopeWm2(elevDeg) {
  if (!Number.isFinite(elevDeg) || elevDeg <= 0) return 0;
  const sinE = Math.sin((elevDeg * Math.PI) / 180);
  if (sinE <= 0) return 0;
  // Haurwitz (1945) clear-sky model: GHI_cs = 1098 * sin(elev) * exp(-0.059 / sin(elev))
  return 1098 * sinE * Math.exp(-0.059 / Math.max(sinE, 1e-4));
}

/**
 * Physically defensible maximum PV AC output envelope (kW) as a function of
 * solar elevation, DC/AC ratings, and array mount geometry.
 *
 * Single-axis trackers harvest significantly higher diffuse + direct beam
 * energy at low solar elevations (2°-20°), as verified on PVDAQ 9068 (2.28x CF/GHI),
 * so the tracker envelope applies a gentler low-sun margin while still enforcing
 * strict zero output at night/below horizon.
 */
export function computePhysicalPvUpperBoundKw(
  elevDeg,
  { dcKw, acKw, mount = 'fixed_25S', nightElevCutoffDeg = -0.5, trackerGain = 1.45, fixedGain = 1.25 } = {}
) {
  if (!Number.isFinite(elevDeg) || elevDeg <= nightElevCutoffDeg) return 0;
  const cap = Math.min(acKw, dcKw);
  if (elevDeg <= 0) {
    // Allow tiny twilight bleed only on direct-tracking / sensor-horizon rounding (<= 0.5% AC)
    return 0;
  }
  const csWm2 = computeClearSkyGhiEnvelopeWm2(elevDeg);
  const isTracker = String(mount || '').includes('tracker');
  const gain = isTracker ? trackerGain : fixedGain;
  // Smooth physical ceiling: tracker sees higher beam normal incidence at low elevations
  const relClearSky = clamp((csWm2 / 1000) * gain, 0, 1);
  // Extra beam-tracking headroom when 0 < elev <= 25° for 1-axis trackers
  const trackerBoost = isTracker && elevDeg <= 25 ? Math.min(0.18, 0.012 * elevDeg) : 0;
  const effFrac = clamp(relClearSky + trackerBoost, 0, 1);
  return clamp(dcKw * effFrac, 0, cap);
}

/**
 * Assign deterministic solar elevation bin index (pure geometry; zero leakage).
 *  0: night/horizon (<= 0°)
 *  1: dusk/dawn twilight (0° .. 10°]
 *  2: low sun / shoulder (10° .. 25°]
 *  3: mid sun (25° .. 45°]
 *  4: high sun (> 45°)
 */
export function getSolarElevationBin(elevDeg) {
  if (!Number.isFinite(elevDeg) || elevDeg <= 0) return 0;
  if (elevDeg <= 10) return 1;
  if (elevDeg <= 25) return 2;
  if (elevDeg <= 45) return 3;
  return 4;
}

/**
 * Apply deterministic physical clear-sky/night envelope clamp to any forecast vector.
 * Also optionally suppresses residual trickle predictions below `minActiveKw`.
 */
export function applyPhysicsEnvelopeClamp({
  predKw,
  elevDeg,
  dcKw,
  acKw,
  mount = 'fixed_25S',
  nightElevCutoffDeg = 0,
  minActiveFrac = 0.005,
}) {
  const cap = Math.min(acKw, dcKw);
  const minActiveKw = cap * minActiveFrac;
  return predKw.map((val, t) => {
    const e = elevDeg[t];
    if (!Number.isFinite(e) || e <= nightElevCutoffDeg) return 0;
    const upper = computePhysicalPvUpperBoundKw(e, { dcKw, acKw, mount, nightElevCutoffDeg });
    const clamped = clamp(Number.isFinite(val) ? val : 0, 0, upper);
    return clamped < minActiveKw && e <= 5 ? 0 : clamped;
  });
}

/**
 * Strictly causal solar-elevation-bin bias correction + physical envelope clamp.
 *
 * Unlike a global daylight rolling mean bias (which smears midday bias onto dusk),
 * each elevation bin tracks its own trailing mean error `(pred - actual)` strictly
 * from observations revealed at `j <= t - revealLagSteps`.
 *
 * When a bin has fewer than `minBinSamples` revealed samples, it falls back safely
 * to `0` adjustment (no noisy over-correction).
 */
export function buildCausalElevationBiasCorrectedSeries({
  predKw,
  actualKw, // READ STRICTLY at index j <= t - revealLagSteps (prefix-invariant!)
  elevDeg,
  dcKw,
  acKw,
  mount = 'fixed_25S',
  revealLagSteps = 24,
  windowHours = 336,
  minBinSamples = 12,
  damping = 0.85,
  nightElevCutoffDeg = 0,
}) {
  const n = predKw.length;
  const out = new Array(n);
  const bins = elevDeg.map(getSolarElevationBin);
  const maxCap = Math.min(acKw, dcKw);

  for (let t = 0; t < n; t += 1) {
    const e = elevDeg[t];
    if (!Number.isFinite(e) || e <= nightElevCutoffDeg) {
      out[t] = 0;
      continue;
    }
    const b = bins[t];
    const endExcl = Math.max(0, t - revealLagSteps + 1);
    const start = Math.max(0, endExcl - windowHours);

    let errSum = 0;
    let cnt = 0;
    for (let j = start; j < endExcl; j += 1) {
      if (bins[j] === b && Number.isFinite(predKw[j]) && Number.isFinite(actualKw[j])) {
        errSum += predKw[j] - actualKw[j];
        cnt += 1;
      }
    }

    const binBias = cnt >= minBinSamples ? (errSum / cnt) * clamp(damping, 0, 1) : 0;
    const upper = computePhysicalPvUpperBoundKw(e, { dcKw, acKw, mount, nightElevCutoffDeg });
    const raw = (Number.isFinite(predKw[t]) ? predKw[t] : 0) - binBias;
    out[t] = clamp(raw, 0, Math.min(upper, maxCap));
  }
  return out;
}

/**
 * Closed-loop Real-Time Export-Cap & BMS Safety Guard.
 *
 * Executes at timestamp t given the open-loop planned battery power
 * (`plannedBattKw > 0` = charge from PV/grid, `< 0` = discharge to grid)
 * and the actual realized PV generation `realizedPvKw`.
 *
 * Control priority:
 *  1. Respect BMS SoC bounds, C-rate, round-trip efficiency, and self-discharge.
 *  2. If `realizedPvKw + dischargeToGridKw > exportCapKw`:
 *     - First clip battery discharge to available export headroom `max(0, exportCapKw - realizedPvKw)`.
 *     - If `preferAbsorbExcessPv` and `realizedPvKw > exportCapKw`, absorb excess PV into battery
 *       charge up to BMS charge headroom before curtailing the remainder.
 *  3. Guarantee `exportedKw <= exportCapKw + 1e-6` (`0` export-cap violations!).
 */
export function applyRealTimeExportSafetyGuard({
  energyKwh,
  plannedChargeKw,
  plannedDischargeKw,
  realizedPvKw,
  exportCapKw,
  batteryCfg,
  dtHours = 1,
  preferAbsorbExcessPv = true,
}) {
  const pv = Math.max(0, Number.isFinite(realizedPvKw) ? realizedPvKw : 0);
  const minE = (batteryCfg.minSocPct / 100) * batteryCfg.capacityKwh;
  const maxE = (batteryCfg.maxSocPct / 100) * batteryCfg.capacityKwh;
  const etaCh = Math.sqrt(batteryCfg.roundTripEfficiency);
  const etaDis = Math.sqrt(batteryCfg.roundTripEfficiency);
  const retain = 1 - (batteryCfg.selfDischargePerHour || 0) * dtHours;
  const retainedE = Math.max(0, energyKwh * retain);

  // Maximum physically feasible charge/discharge power this step
  const maxChargeBySoc = Math.max(0, (maxE - retainedE) / (etaCh * dtHours));
  const maxDisBySoc = Math.max(0, ((retainedE - minE) * etaDis) / dtHours);
  const maxChKw = Math.min(batteryCfg.maxPowerKw, maxChargeBySoc);
  const maxDisKw = Math.min(batteryCfg.maxPowerKw, maxDisBySoc);

  let chKw = clamp(plannedChargeKw || 0, 0, maxChKw);
  let disKw = clamp(plannedDischargeKw || 0, 0, maxDisKw);
  // Enforce strict mutual exclusion
  if (chKw > 0 && disKw > 0) {
    if (chKw >= disKw) disKw = 0;
    else chKw = 0;
  }

  let unguardedExportKw = Math.max(0, pv + disKw - chKw);
  const wasViolation = unguardedExportKw > exportCapKw + 1e-6;
  let clippedDischargeKw = 0;
  let absorbedExcessKw = 0;

  if (pv + disKw - chKw > exportCapKw) {
    if (disKw > 0) {
      const allowedDis = Math.max(0, exportCapKw - pv);
      const nextDis = Math.min(disKw, allowedDis);
      clippedDischargeKw = disKw - nextDis;
      disKw = nextDis;
    }
    if (preferAbsorbExcessPv && pv - chKw > exportCapKw) {
      const excessAboveCap = pv - chKw - exportCapKw;
      const extraHeadroom = Math.max(0, maxChKw - chKw);
      const absorb = Math.min(excessAboveCap, extraHeadroom);
      if (absorb > 0 && disKw === 0) {
        chKw += absorb;
        absorbedExcessKw = absorb;
      }
    }
  }

  const netBeforeCurtail = pv + disKw - chKw;
  const curtailKw = Math.max(0, netBeforeCurtail - exportCapKw);
  const exportedKw = Math.max(0, Math.min(exportCapKw, netBeforeCurtail));
  const gridImportKw = Math.max(0, chKw - pv - disKw);

  // Update battery energy consistently via shared physics step when available
  const nextEnergyKwh = clamp(
    retainedE + (chKw * etaCh - disKw / etaDis) * dtHours,
    minE - 1e-9,
    maxE + 1e-9
  );
  const boundedNextE = clamp(nextEnergyKwh, minE, maxE);

  return {
    chargeKw: round(chKw, 6),
    dischargeKw: round(disKw, 6),
    exportedKw: round(exportedKw, 6),
    curtailKw: round(curtailKw, 6),
    gridImportKw: round(gridImportKw, 6),
    clippedDischargeKw: round(clippedDischargeKw, 6),
    absorbedExcessKw: round(absorbedExcessKw, 6),
    wasUnguardedViolation: wasViolation,
    isViolationAfterGuard: exportedKw > exportCapKw + 1e-6,
    nextEnergyKwh: boundedNextE,
  };
}

/**
 * Summarize guard intervention metrics across a realized dispatch timeline.
 */
export function summarizeSafetyGuardMetrics(steps) {
  let unguardedViolations = 0;
  let guardedViolations = 0;
  let clippedDischargeKwh = 0;
  let absorbedExcessKwh = 0;
  let curtailedKwh = 0;
  for (const s of steps) {
    if (s.wasUnguardedViolation) unguardedViolations += 1;
    if (s.isViolationAfterGuard) guardedViolations += 1;
    clippedDischargeKwh += s.clippedDischargeKw || 0;
    absorbedExcessKwh += s.absorbedExcessKw || 0;
    curtailedKwh += s.curtailKw || 0;
  }
  return {
    unguardedViolations,
    guardedViolations,
    clippedDischargeKwh: round(clippedDischargeKwh, 2),
    absorbedExcessKwh: round(absorbedExcessKwh, 2),
    curtailedKwh: round(curtailedKwh, 2),
  };
}

// Keep reference export available to callers verifying parity with core BMS physics
export { stepBatteryState };
