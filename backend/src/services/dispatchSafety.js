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
 * Closed-loop Symmetric Real-Time Grid (Import + Export) & BMS Safety Guard (Phase 7B).
 *
 * Executes causally at timestamp t given the open-loop planned battery action
 * (`plannedChargeKw`, `plannedDischargeKw`), realized PV generation `realizedPvKw`,
 * and realized site load `realizedLoadKw` (default 0 for PV+BESS export sites).
 *
 * Control priority:
 *  1. Strictly enforce BMS SoC bounds, asymmetric/symmetric charge & discharge power limits,
 *     round-trip efficiency, self-discharge, and mutual exclusion (no simultaneous chg/dis).
 *  2. Export-cap protection (`netToGrid = pv - load + dis - ch <= exportCapKw`):
 *     - First clip planned discharge down to available export headroom.
 *     - If `preferAbsorbExcessPv` and `pv - load - ch > exportCapKw`, absorb excess PV into
 *       battery charge up to BMS headroom before curtailing the remainder.
 *  3. Import-cap protection (`netFromGrid = load - pv + ch - dis <= importCapKw`):
 *     - First clip planned charging down to available import headroom.
 *     - If `preferEmergencyDischarge` and `load - pv - dis > importCapKw`, apply bounded
 *       emergency discharge up to BMS headroom.
 *  4. Report unmitigated excess honestly if physical generation/load exceeds both grid cap
 *     and maximum feasible BMS action.
 */
export function applyRealTimeGridSafetyGuard({
  energyKwh,
  plannedChargeKw = 0,
  plannedDischargeKw = 0,
  realizedPvKw = 0,
  realizedLoadKw = 0,
  exportCapKw = Infinity,
  importCapKw = Infinity,
  batteryCfg,
  dtHours = 1,
  preferAbsorbExcessPv = true,
  preferEmergencyDischarge = true,
}) {
  const pv = Math.max(0, Number.isFinite(realizedPvKw) ? realizedPvKw : 0);
  const load = Math.max(0, Number.isFinite(realizedLoadKw) ? realizedLoadKw : 0);
  const effExportCap = exportCapKw === null || exportCapKw === undefined ? Infinity : Number(exportCapKw);
  const effImportCap = importCapKw === null || importCapKw === undefined ? Infinity : Number(importCapKw);
  const minE = (batteryCfg.minSocPct / 100) * batteryCfg.capacityKwh;
  const maxE = (batteryCfg.maxSocPct / 100) * batteryCfg.capacityKwh;
  const etaCh = Math.sqrt(batteryCfg.roundTripEfficiency);
  const etaDis = Math.sqrt(batteryCfg.roundTripEfficiency);
  const maxChRating = batteryCfg.maxChargeKw ?? batteryCfg.maxPowerKw;
  const maxDisRating = batteryCfg.maxDischargeKw ?? batteryCfg.maxPowerKw;
  const retain = 1 - (batteryCfg.selfDischargePerHour || 0) * dtHours;
  const retainedE = Math.max(0, energyKwh * retain);

  const maxChargeBySoc = Math.max(0, (maxE - retainedE) / (etaCh * dtHours));
  const maxDisBySoc = Math.max(0, ((retainedE - minE) * etaDis) / dtHours);
  const maxChKw = Math.min(maxChRating, maxChargeBySoc);
  const maxDisKw = Math.min(maxDisRating, maxDisBySoc);

  let chKw = clamp(Number.isFinite(plannedChargeKw) ? plannedChargeKw : 0, 0, maxChKw);
  let disKw = clamp(Number.isFinite(plannedDischargeKw) ? plannedDischargeKw : 0, 0, maxDisKw);
  if (chKw > 0 && disKw > 0) {
    if (chKw >= disKw) disKw = 0;
    else chKw = 0;
  }

  const unguardedExportKw = Math.max(0, pv - load + disKw - chKw);
  const unguardedImportKw = Math.max(0, load - pv + chKw - disKw);
  const wasUnguardedExportViolation = Number.isFinite(effExportCap) && unguardedExportKw > effExportCap + 1e-6;
  const wasUnguardedImportViolation = Number.isFinite(effImportCap) && unguardedImportKw > effImportCap + 1e-6;

  let clippedDischargeKw = 0;
  let absorbedExcessKw = 0;
  let clippedChargeKw = 0;
  let emergencyDischargeKw = 0;

  // --- EXPORT-CAP GUARD ---
  if (Number.isFinite(effExportCap) && pv - load + disKw - chKw > effExportCap) {
    if (disKw > 0) {
      const allowedDis = Math.max(0, effExportCap - (pv - load) + chKw);
      const nextDis = Math.min(disKw, allowedDis);
      clippedDischargeKw = disKw - nextDis;
      disKw = nextDis;
    }
    if (preferAbsorbExcessPv && pv - load - chKw > effExportCap && disKw <= 1e-9) {
      const excessAboveCap = pv - load - chKw - effExportCap;
      const extraHeadroom = Math.max(0, maxChKw - chKw);
      const absorb = Math.min(excessAboveCap, extraHeadroom);
      if (absorb > 0) {
        chKw += absorb;
        absorbedExcessKw = absorb;
      }
    }
  }

  // --- IMPORT-CAP GUARD ---
  if (Number.isFinite(effImportCap) && load - pv + chKw - disKw > effImportCap) {
    if (chKw > 0) {
      const allowedCh = Math.max(0, effImportCap - (load - pv) + disKw);
      const nextCh = Math.min(chKw, allowedCh);
      clippedChargeKw = chKw - nextCh;
      chKw = nextCh;
    }
    if (preferEmergencyDischarge && load - pv - disKw > effImportCap && chKw <= 1e-9) {
      const excessImport = load - pv - disKw - effImportCap;
      const extraDisHeadroom = Math.max(0, maxDisKw - disKw);
      const emDis = Math.min(excessImport, extraDisHeadroom);
      if (emDis > 0) {
        disKw += emDis;
        emergencyDischargeKw = emDis;
      }
    }
  }

  // Final mutual exclusion guard against floating-point edge dust
  if (chKw > 1e-9 && disKw > 1e-9) {
    if (chKw >= disKw) disKw = 0;
    else chKw = 0;
  }

  const netToGrid = pv - load + disKw - chKw;
  const curtailKw = Number.isFinite(effExportCap) ? Math.max(0, netToGrid - effExportCap) : 0;
  const exportedKw = Number.isFinite(effExportCap) ? Math.max(0, Math.min(effExportCap, netToGrid)) : Math.max(0, netToGrid);
  const gridImportKw = Math.max(0, -netToGrid);
  const unmitigatedImportExcessKw = Number.isFinite(effImportCap) ? Math.max(0, gridImportKw - effImportCap) : 0;

  const isExportViolationAfterGuard = Number.isFinite(effExportCap) && exportedKw > effExportCap + 1e-6;
  const isImportViolationAfterGuard = Number.isFinite(effImportCap) && gridImportKw > effImportCap + 1e-6;

  const nextEnergyKwh = clamp(
    retainedE + (chKw * etaCh - disKw / etaDis) * dtHours,
    minE,
    maxE
  );

  return {
    chargeKw: round(chKw, 6),
    dischargeKw: round(disKw, 6),
    exportedKw: round(exportedKw, 6),
    curtailKw: round(curtailKw, 6),
    gridImportKw: round(gridImportKw, 6),
    clippedDischargeKw: round(clippedDischargeKw, 6),
    absorbedExcessKw: round(absorbedExcessKw, 6),
    clippedChargeKw: round(clippedChargeKw, 6),
    emergencyDischargeKw: round(emergencyDischargeKw, 6),
    unmitigatedImportExcessKw: round(unmitigatedImportExcessKw, 6),
    wasUnguardedExportViolation,
    wasUnguardedImportViolation,
    wasUnguardedViolation: wasUnguardedExportViolation || wasUnguardedImportViolation,
    isExportViolationAfterGuard,
    isImportViolationAfterGuard,
    isViolationAfterGuard: isExportViolationAfterGuard || isImportViolationAfterGuard,
    nextEnergyKwh,
  };
}

/**
 * Backward-compatible export-only wrapper delegating to `applyRealTimeGridSafetyGuard`.
 */
export function applyRealTimeExportSafetyGuard(args) {
  return applyRealTimeGridSafetyGuard({
    ...args,
    realizedLoadKw: args.realizedLoadKw ?? 0,
    importCapKw: args.importCapKw ?? Infinity,
  });
}

/**
 * Summarize symmetric guard intervention metrics across a realized dispatch timeline.
 */
export function summarizeSafetyGuardMetrics(steps) {
  let unguardedViolations = 0;
  let unguardedExportViolations = 0;
  let unguardedImportViolations = 0;
  let guardedViolations = 0;
  let guardedExportViolations = 0;
  let guardedImportViolations = 0;
  let clippedDischargeKwh = 0;
  let clippedChargeKwh = 0;
  let absorbedExcessKwh = 0;
  let emergencyDischargeKwh = 0;
  let curtailedKwh = 0;
  let unmitigatedImportExcessKwh = 0;

  for (const s of steps) {
    const expU = s.wasUnguardedExportViolation ?? s.wasUnguardedViolation ?? false;
    const impU = s.wasUnguardedImportViolation ?? false;
    const expG = s.isExportViolationAfterGuard ?? s.isViolationAfterGuard ?? false;
    const impG = s.isImportViolationAfterGuard ?? false;
    if (expU) unguardedExportViolations += 1;
    if (impU) unguardedImportViolations += 1;
    if (expU || impU) unguardedViolations += 1;
    if (expG) guardedExportViolations += 1;
    if (impG) guardedImportViolations += 1;
    if (expG || impG) guardedViolations += 1;
    clippedDischargeKwh += s.clippedDischargeKw || 0;
    clippedChargeKwh += s.clippedChargeKw || 0;
    absorbedExcessKwh += s.absorbedExcessKw || 0;
    emergencyDischargeKwh += s.emergencyDischargeKw || 0;
    curtailedKwh += s.curtailKw || 0;
    unmitigatedImportExcessKwh += s.unmitigatedImportExcessKw || 0;
  }
  return {
    unguardedViolations,
    unguardedExportViolations,
    unguardedImportViolations,
    guardedViolations,
    guardedExportViolations,
    guardedImportViolations,
    clippedDischargeKwh: round(clippedDischargeKwh, 2),
    clippedChargeKwh: round(clippedChargeKwh, 2),
    absorbedExcessKwh: round(absorbedExcessKwh, 2),
    emergencyDischargeKwh: round(emergencyDischargeKwh, 2),
    curtailedKwh: round(curtailedKwh, 2),
    unmitigatedImportExcessKwh: round(unmitigatedImportExcessKwh, 2),
  };
}

// Keep reference export available to callers verifying parity with core BMS physics
export { stepBatteryState };
