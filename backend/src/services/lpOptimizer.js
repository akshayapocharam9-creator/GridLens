import { createRequire } from 'node:module';
import { AppError } from '../http/validate.js';
import { clamp, computeSolarPowerKw, computeWindPowerKw, DEFAULT_PHYSICS_PARAMS, round, stepBatteryState } from './physics.js';
import { getSettings } from './telemetry.js';
import { getTouRate } from './storageOptimizer.js';
import { applyRealTimeGridSafetyGuard, summarizeSafetyGuardMetrics } from './dispatchSafety.js';
import { getCausalForecast, haversineDistanceKm } from './weatherStore.js';

const require = createRequire(import.meta.url);
let highsInstancePromise = null;

/**
 * Load and cache a single HiGHS 1.16.1 WASM solver instance (MIT, zero transitive deps, offline).
 */
export async function getHighsSolver() {
  if (!highsInstancePromise) {
    const highsLoader = require('highs');
    highsInstancePromise = highsLoader();
  }
  return highsInstancePromise;
}

function fmtCoeff(val) {
  if (!Number.isFinite(val) || Math.abs(val) < 1e-12) return '0';
  return Number(val.toPrecision(12)).toString();
}

function addSignedTerm(parts, coeff, varName) {
  if (!Number.isFinite(coeff) || Math.abs(coeff) < 1e-12) return;
  const absStr = fmtCoeff(Math.abs(coeff));
  if (parts.length === 0) {
    parts.push(coeff < 0 ? `- ${absStr} ${varName}` : `${absStr} ${varName}`);
  } else {
    parts.push(coeff < 0 ? `- ${absStr} ${varName}` : `+ ${absStr} ${varName}`);
  }
}

/**
 * Independent post-solve physical constraint validator.
 * Re-checks every constraint purely from numerical dispatch output without trusting solver status.
 */
export function validateDispatchSchedule(schedule, params, { tolerance = 1e-3 } = {}) {
  const {
    steps,
    capacityKwh,
    initialSocPct,
    minSocPct,
    maxSocPct,
    effectiveMinEnergyKwh = null,
    reserveEnergyKwh = 0,
    maxChargeKw,
    maxDischargeKw,
    maxGridImportKw,
    maxGridExportKw,
    chargeEfficiency,
    dischargeEfficiency,
    selfDischargePerHour,
    dtHours = 1,
    existingBillingPeakKw = 0,
    terminalTargetEnergyKwh = null,
    enforceHardTerminal = true,
    enforceGridMutex = true,
    reportedPeakGridKw = null,
  } = params;

  const violations = [];
  const minEnergyKwh = (minSocPct / 100) * capacityKwh;
  const maxEnergyKwh = (maxSocPct / 100) * capacityKwh;
  const effMinE = effectiveMinEnergyKwh !== null
    ? Number(effectiveMinEnergyKwh)
    : clamp(minEnergyKwh + Math.max(0, reserveEnergyKwh), minEnergyKwh, maxEnergyKwh);
  const retention = Math.max(0, 1 - selfDischargePerHour * dtHours);

  let prevEnergyKwh = (initialSocPct / 100) * capacityKwh;
  let maxPowerBalanceErrorKw = 0;
  let maxEnergyBalanceErrorKwh = 0;
  let maxSimultaneousKw = 0;
  let maxSimultaneousGridKw = 0;
  let maxObservedImportKw = 0;

  if (!Array.isArray(schedule) || schedule.length !== steps.length) {
    return {
      valid: false,
      violations: [{ hour: -1, constraint: 'length_mismatch', detail: `Expected ${steps.length} rows, got ${schedule?.length}` }],
      maxPowerBalanceErrorKw: Infinity,
      maxEnergyBalanceErrorKwh: Infinity,
      maxSimultaneousKw: Infinity,
      maxSimultaneousGridKw: Infinity,
      effectiveMinEnergyKwh: round(effMinE, 3),
      terminalTargetMet: false,
      unmetTerminalTargetKwh: Infinity,
    };
  }

  for (let t = 0; t < schedule.length; t += 1) {
    const row = schedule[t];
    const s = steps[t];
    const chg = Number(row.chargeKw);
    const dis = Number(row.dischargeKw);
    const imp = Number(row.gridImportKw);
    const exp = Number(row.gridExportKw);
    const curt = Number(row.curtailmentKw);
    const eEnd = Number(row.energyStoredKwh);

    if ([chg, dis, imp, exp, curt, eEnd].some((v) => !Number.isFinite(v))) {
      violations.push({ hour: t, constraint: 'non_finite', detail: 'Non-finite dispatch value' });
      continue;
    }

    // 1. Power balance
    const lhs = s.genKw - curt + imp - exp + dis - chg;
    const pErr = Math.abs(lhs - s.loadKw);
    if (pErr > maxPowerBalanceErrorKw) maxPowerBalanceErrorKw = pErr;
    if (pErr > tolerance) {
      violations.push({ hour: t, constraint: 'power_balance', detail: `residual ${pErr.toFixed(5)} kW` });
    }

    // 2. Energy conservation (including self-discharge & one-way efficiencies)
    const expectedE = retention * prevEnergyKwh + chargeEfficiency * chg * dtHours - (dis / dischargeEfficiency) * dtHours;
    const eErr = Math.abs(eEnd - expectedE);
    if (eErr > maxEnergyBalanceErrorKwh) maxEnergyBalanceErrorKwh = eErr;
    if (eErr > tolerance) {
      violations.push({ hour: t, constraint: 'energy_balance', detail: `residual ${eErr.toFixed(5)} kWh` });
    }

    // 3. SoC bounds (including reserve-adjusted effective floor)
    if (eEnd < minEnergyKwh - tolerance || eEnd > maxEnergyKwh + tolerance) {
      violations.push({ hour: t, constraint: 'soc_bounds', detail: `E=${eEnd.toFixed(3)} not in [${minEnergyKwh.toFixed(3)}, ${maxEnergyKwh.toFixed(3)}]` });
    } else if (eEnd < effMinE - tolerance) {
      violations.push({ hour: t, constraint: 'reserve_floor', detail: `E=${eEnd.toFixed(3)} kWh violates reserve-adjusted floor ${effMinE.toFixed(3)} kWh (base min ${minEnergyKwh.toFixed(3)} kWh)` });
    }

    // 4. Power limits
    if (chg < -tolerance || chg > maxChargeKw + tolerance) {
      violations.push({ hour: t, constraint: 'charge_limit', detail: `chg=${chg.toFixed(3)} exceeds ${maxChargeKw}` });
    }
    if (dis < -tolerance || dis > maxDischargeKw + tolerance) {
      violations.push({ hour: t, constraint: 'discharge_limit', detail: `dis=${dis.toFixed(3)} exceeds ${maxDischargeKw}` });
    }

    // 5. Grid limits
    if (imp < -tolerance || imp > maxGridImportKw + tolerance) {
      violations.push({ hour: t, constraint: 'grid_import_limit', detail: `imp=${imp.toFixed(3)} exceeds ${maxGridImportKw}` });
    }
    if (exp < -tolerance || exp > maxGridExportKw + tolerance) {
      violations.push({ hour: t, constraint: 'grid_export_limit', detail: `exp=${exp.toFixed(3)} exceeds ${maxGridExportKw}` });
    }

    // 6. Curtailment bounds
    if (curt < -tolerance || curt > Math.max(0, s.genKw) + tolerance) {
      violations.push({ hour: t, constraint: 'curtailment_bounds', detail: `curt=${curt.toFixed(3)} outside [0, ${Math.max(0, s.genKw)}]` });
    }

    // 7. Battery mutual exclusion (no simultaneous charge & discharge)
    const simKw = Math.min(Math.max(0, chg), Math.max(0, dis));
    if (simKw > maxSimultaneousKw) maxSimultaneousKw = simKw;
    if (simKw > tolerance) {
      violations.push({ hour: t, constraint: 'simultaneous_charge_discharge', detail: `min(chg,dis)=${simKw.toFixed(4)} kW` });
    }

    // 7b. Grid mutual exclusion (no simultaneous import & export pass-through arbitrage)
    const simGridKw = Math.min(Math.max(0, imp), Math.max(0, exp));
    if (simGridKw > maxSimultaneousGridKw) maxSimultaneousGridKw = simGridKw;
    if (enforceGridMutex && simGridKw > tolerance) {
      violations.push({ hour: t, constraint: 'simultaneous_grid_import_export', detail: `min(imp,exp)=${simGridKw.toFixed(4)} kW` });
    }

    if (imp > maxObservedImportKw) maxObservedImportKw = imp;
    prevEnergyKwh = eEnd;
  }

  // 8. Peak tracking
  if (reportedPeakGridKw !== null) {
    const reqPeak = Math.max(existingBillingPeakKw, maxObservedImportKw);
    if (reportedPeakGridKw < reqPeak - tolerance) {
      violations.push({ hour: schedule.length - 1, constraint: 'peak_tracking', detail: `peak=${reportedPeakGridKw} < ${reqPeak}` });
    }
  }

  // 9. Terminal SoC requirement (only counted as violation when hard mode requested)
  const finalE = schedule.length > 0 ? Number(schedule[schedule.length - 1].energyStoredKwh) : prevEnergyKwh;
  const targetE = terminalTargetEnergyKwh ?? (initialSocPct / 100) * capacityKwh;
  const unmetTerminalTargetKwh = Math.max(0, targetE - finalE);
  const terminalTargetMet = unmetTerminalTargetKwh <= tolerance;
  if (enforceHardTerminal && !terminalTargetMet) {
    violations.push({
      hour: schedule.length - 1,
      constraint: 'terminal_soc',
      detail: `final E=${finalE.toFixed(3)} kWh < target ${targetE.toFixed(3)} kWh (unmet ${unmetTerminalTargetKwh.toFixed(3)} kWh)`,
    });
  }

  return {
    valid: violations.length === 0,
    violations,
    maxPowerBalanceErrorKw: round(maxPowerBalanceErrorKw, 6),
    maxEnergyBalanceErrorKwh: round(maxEnergyBalanceErrorKwh, 6),
    maxSimultaneousKw: round(maxSimultaneousKw, 6),
    maxSimultaneousGridKw: round(maxSimultaneousGridKw, 6),
    effectiveMinEnergyKwh: round(effMinE, 3),
    terminalTargetMet,
    unmetTerminalTargetKwh: round(unmetTerminalTargetKwh, 4),
  };
}

/**
 * Solve a single multi-period battery dispatch optimization problem (LP or MILP) using HiGHS WASM.
 *
 * Uses CPLEX LP format for reproducible, presolved optimization.
 * Set `enforceNoSimultaneous: true` (default) to add binary variables z_t ∈ {0,1} preventing
 * simultaneous charging and discharging even when curtailment penalties or negative tariffs apply.
 */
export async function solveDispatchHorizon({
  steps,
  capacityKwh = 120,
  maxChargeKw = 40,
  maxDischargeKw = 40,
  minSocPct = 15,
  maxSocPct = 95,
  initialSocPct = 55,
  roundTripEfficiencyPct = 90,
  chargeEfficiency = null,
  dischargeEfficiency = null,
  selfDischargePerHour = DEFAULT_PHYSICS_PARAMS.battery.selfDischargePerHour,
  dtHours = 1,
  maxGridImportKw = null,
  maxGridExportKw = null,
  exportTariffPerKwh = 0,
  degradationCostPerKwh = 1.0,
  curtailmentPenaltyPerKwh = 0.5,
  demandChargePerKwMonth = 320,
  demandChargeWeight = null,
  existingBillingPeakKw = 0,
  terminalSocTargetPct = null, // null => E_end >= E_init
  terminalConstraintMode = 'hard', // 'hard' | 'soft'
  terminalPenaltyPerKwh = 500,
  enforceNoSimultaneous = true,
  reserveEnergyKwh = 0,
  highsOptions = {},
}) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error('steps must be a non-empty array');
  }
  const H = steps.length;
  const oneWayEff = Math.sqrt(clamp(roundTripEfficiencyPct, 50, 99.9) / 100);
  const etaC = chargeEfficiency !== null ? clamp(chargeEfficiency, 0.5, 1.0) : oneWayEff;
  const etaD = dischargeEfficiency !== null ? clamp(dischargeEfficiency, 0.5, 1.0) : oneWayEff;
  const sigma = Math.max(0, selfDischargePerHour);
  const retention = Math.max(0, 1 - sigma * dtHours);

  if (!Number.isFinite(capacityKwh) || capacityKwh <= 0) {
    throw new AppError(400, 'INVALID_CAPACITY', 'capacityKwh must be positive.');
  }
  if (!Number.isFinite(minSocPct) || !Number.isFinite(maxSocPct) || minSocPct < 0 || maxSocPct > 100 || minSocPct >= maxSocPct) {
    throw new AppError(400, 'INVALID_SOC_BOUNDS', `Invalid SoC bounds [${minSocPct}%, ${maxSocPct}%]; require 0 <= minSocPct < maxSocPct <= 100.`);
  }
  if (!Number.isFinite(initialSocPct) || initialSocPct < minSocPct || initialSocPct > maxSocPct) {
    throw new AppError(
      400,
      'INVALID_INITIAL_SOC',
      `initialSocPct (${initialSocPct}%) must lie within allowed SoC bounds [${minSocPct}%, ${maxSocPct}%].`
    );
  }
  const minE = (minSocPct / 100) * capacityKwh;
  const maxE = (maxSocPct / 100) * capacityKwh;
  const initE = (initialSocPct / 100) * capacityKwh;
  if (!Number.isFinite(reserveEnergyKwh) || reserveEnergyKwh < 0 || minE + reserveEnergyKwh > maxE) {
    throw new AppError(
      400,
      'INVALID_RESERVE_ENERGY',
      `reserveEnergyKwh (${reserveEnergyKwh} kWh) must be >= 0 and <= usable battery span (${round(maxE - minE, 2)} kWh).`
    );
  }
  const effMinE = minE + reserveEnergyKwh;

  const targetSocPct = terminalSocTargetPct === null || terminalSocTargetPct === undefined
    ? initialSocPct
    : Number(terminalSocTargetPct);
  if (!Number.isFinite(targetSocPct) || targetSocPct < minSocPct || targetSocPct > maxSocPct) {
    throw new AppError(
      400,
      'INVALID_TERMINAL_SOC',
      `terminalSocTargetPct (${targetSocPct}%) must lie within allowed SoC bounds [${minSocPct}%, ${maxSocPct}%].`
    );
  }
  const targetE = (targetSocPct / 100) * capacityKwh;

  const maxLoad = steps.reduce((mx, s) => Math.max(mx, Math.max(0, Number(s.loadKw || 0))), 0);
  const maxGen = steps.reduce((mx, s) => Math.max(mx, Math.max(0, Number(s.genKw || 0))), 0);
  const gImpMax = maxGridImportKw === null || maxGridImportKw === undefined
    ? Math.max(1000, maxLoad * 2 + maxChargeKw)
    : Math.max(0, Number(maxGridImportKw));
  const gExpMax = maxGridExportKw === null || maxGridExportKw === undefined
    ? Math.max(1000, maxGen * 2 + maxDischargeKw)
    : Math.max(0, Number(maxGridExportKw));

  const demWeight = demandChargeWeight === null || demandChargeWeight === undefined
    ? (H * dtHours) / (24 * 30)
    : Math.max(0, Number(demandChargeWeight));
  const demCoeff = Math.max(0, demandChargePerKwMonth) * demWeight;

  // Build CPLEX LP problem string
  const objTerms = [];
  const constraints = [];
  const bounds = [];
  const binaries = [];

  for (let t = 0; t < H; t += 1) {
    const s = steps[t];
    const gen = Math.max(0, Number(s.genKw || 0));
    const load = Math.max(0, Number(s.loadKw || 0));
    const cImp = Number(s.importRate ?? 8.2) * dtHours;
    const cExp = Number(s.exportRate ?? exportTariffPerKwh) * dtHours;
    const cDeg = Number(degradationCostPerKwh) * dtHours;
    const cCurt = Number(curtailmentPenaltyPerKwh) * dtHours;

    addSignedTerm(objTerms, cImp, `gi_${t}`);
    addSignedTerm(objTerms, -cExp, `ge_${t}`);
    addSignedTerm(objTerms, cDeg, `pc_${t}`);
    addSignedTerm(objTerms, cDeg, `pd_${t}`);
    addSignedTerm(objTerms, cCurt, `cu_${t}`);

    // Power balance: gi_t - ge_t + pd_t - pc_t - cu_t = load - gen
    constraints.push(` bal_${t}: gi_${t} - ge_${t} + pd_${t} - pc_${t} - cu_${t} = ${fmtCoeff(load - gen)}`);

    // SoC dynamics: E_t - retention*E_{t-1} - etaC*dt*pc_t + (dt/etaD)*pd_t = 0
    const chgCoeff = etaC * dtHours;
    const disCoeff = dtHours / etaD;
    if (t === 0) {
      constraints.push(` soc_${t}: e_${t} - ${fmtCoeff(chgCoeff)} pc_${t} + ${fmtCoeff(disCoeff)} pd_${t} = ${fmtCoeff(retention * initE)}`);
    } else {
      constraints.push(` soc_${t}: e_${t} - ${fmtCoeff(retention)} e_${t - 1} - ${fmtCoeff(chgCoeff)} pc_${t} + ${fmtCoeff(disCoeff)} pd_${t} = 0`);
    }

    // Peak demand tracking: always enforce pk >= gi_t so reported peakGridKw is always exact
    constraints.push(` pk_${t}: pk - gi_${t} >= 0`);

    // Mutual exclusion via binary variable z_t ∈ {0, 1}: pc_t <= Pchg*z_t, pd_t <= Pdis*(1 - z_t)
    // Grid mutual exclusion via binary variable u_t ∈ {0, 1}: gi_t <= Gimp*u_t, ge_t <= Gexp*(1 - u_t)
    // Prevents both battery loss-burning AND artificial grid pass-through arbitrage (e.g. exportRate > importRate)
    if (enforceNoSimultaneous) {
      constraints.push(` mxc_${t}: pc_${t} - ${fmtCoeff(maxChargeKw)} z_${t} <= 0`);
      constraints.push(` mxd_${t}: pd_${t} + ${fmtCoeff(maxDischargeKw)} z_${t} <= ${fmtCoeff(maxDischargeKw)}`);
      binaries.push(`z_${t}`);
      constraints.push(` gxi_${t}: gi_${t} - ${fmtCoeff(gImpMax)} u_${t} <= 0`);
      constraints.push(` gxe_${t}: ge_${t} + ${fmtCoeff(gExpMax)} u_${t} <= ${fmtCoeff(gExpMax)}`);
      binaries.push(`u_${t}`);
    }

    bounds.push(` 0 <= gi_${t} <= ${fmtCoeff(gImpMax)}`);
    bounds.push(` 0 <= ge_${t} <= ${fmtCoeff(gExpMax)}`);
    bounds.push(` 0 <= pc_${t} <= ${fmtCoeff(maxChargeKw)}`);
    bounds.push(` 0 <= pd_${t} <= ${fmtCoeff(maxDischargeKw)}`);
    bounds.push(` 0 <= cu_${t} <= ${fmtCoeff(gen)}`);
    bounds.push(` ${fmtCoeff(effMinE)} <= e_${t} <= ${fmtCoeff(maxE)}`);
  }

  // Peak demand incremental charge relative to existing billing peak
  if (demCoeff > 0) {
    addSignedTerm(objTerms, demCoeff, 'pk');
  }
  const pkUpper = Math.max(gImpMax, existingBillingPeakKw);
  bounds.push(` ${fmtCoeff(Math.max(0, existingBillingPeakKw))} <= pk <= ${fmtCoeff(pkUpper)}`);

  // Terminal energy constraint: E_{H-1} (+ s_term if soft) >= targetE
  if (terminalConstraintMode === 'soft') {
    addSignedTerm(objTerms, Math.max(0, terminalPenaltyPerKwh), 's_term');
    constraints.push(` term_e: e_${H - 1} + s_term >= ${fmtCoeff(targetE)}`);
    bounds.push(` 0 <= s_term <= ${fmtCoeff(Math.max(0, capacityKwh * 2))}`);
  } else {
    constraints.push(` term_e: e_${H - 1} >= ${fmtCoeff(targetE)}`);
  }

  if (objTerms.length === 0) {
    objTerms.push('0 pk');
  }

  const sections = [
    'Minimize',
    ` obj: ${objTerms.join(' ')}`,
    'Subject To',
    ...constraints,
    'Bounds',
    ...bounds,
  ];
  if (binaries.length > 0) {
    sections.push('Binary', ...binaries.map((b) => ` ${b}`));
  }
  sections.push('End');
  const lpString = sections.join('\n');

  const highs = await getHighsSolver();
  const solveOpts = {
    presolve: 'on',
    output_flag: false,
    log_to_console: false,
    threads: 1,
    mip_rel_gap: 1e-6,
    time_limit: 5,
    ...highsOptions,
  };

  const t0 = performance.now();
  const solution = highs.solve(lpString, solveOpts);
  const solveMs = round(performance.now() - t0, 3);

  if (solution.Status !== 'Optimal') {
    return {
      status: solution.Status,
      feasible: false,
      solver: 'highs@1.16.1 (WASM)',
      formulation: enforceNoSimultaneous ? 'MILP' : 'LP',
      solveMs,
      objectiveValue: null,
      schedule: [],
      validation: { valid: false, violations: [{ hour: -1, constraint: 'solver_status', detail: solution.Status }] },
    };
  }

  const cols = solution.Columns || {};
  const val = (name) => {
    const x = Number(cols[name]?.Primal ?? 0);
    return Math.abs(x) < 1e-9 ? 0 : x;
  };

  const peakGridKw = val('pk');
  const schedule = [];
  for (let t = 0; t < H; t += 1) {
    const chg = val(`pc_${t}`);
    const dis = val(`pd_${t}`);
    const imp = val(`gi_${t}`);
    const exp = val(`ge_${t}`);
    const curt = val(`cu_${t}`);
    const eStored = val(`e_${t}`);
    schedule.push({
      ts: steps[t].ts,
      genKw: Number(steps[t].genKw || 0),
      loadKw: Number(steps[t].loadKw || 0),
      chargeKw: chg,
      dischargeKw: dis,
      batteryNetKw: chg - dis,
      gridImportKw: imp,
      gridExportKw: exp,
      curtailmentKw: curt,
      energyStoredKwh: eStored,
      socPct: (eStored / capacityKwh) * 100,
      importRate: Number(steps[t].importRate ?? 8.2),
      exportRate: Number(steps[t].exportRate ?? exportTariffPerKwh),
      zMode: enforceNoSimultaneous ? Math.round(val(`z_${t}`)) : null,
    });
  }

  // Independently validate against raw physics constraints (unrounded values!)
  const validation = validateDispatchSchedule(schedule, {
    steps,
    capacityKwh,
    initialSocPct,
    minSocPct,
    maxSocPct,
    effectiveMinEnergyKwh: effMinE,
    reserveEnergyKwh,
    maxChargeKw,
    maxDischargeKw,
    maxGridImportKw: gImpMax,
    maxGridExportKw: gExpMax,
    chargeEfficiency: etaC,
    dischargeEfficiency: etaD,
    selfDischargePerHour: sigma,
    dtHours,
    existingBillingPeakKw,
    terminalTargetEnergyKwh: targetE,
    enforceHardTerminal: terminalConstraintMode === 'hard',
    enforceGridMutex: enforceNoSimultaneous,
    reportedPeakGridKw: peakGridKw,
  });

  // Breakdown of economic cost components (reconciles exactly with HiGHS objectiveValue)
  let importEnergyCost = 0;
  let exportRevenue = 0;
  let degradationCost = 0;
  let curtailmentCost = 0;
  let throughputKwh = 0;
  let totalImportKwh = 0;
  let totalExportKwh = 0;
  let totalCurtailmentKwh = 0;

  for (const r of schedule) {
    importEnergyCost += r.gridImportKw * r.importRate * dtHours;
    exportRevenue += r.gridExportKw * r.exportRate * dtHours;
    const thr = (r.chargeKw + r.dischargeKw) * dtHours;
    throughputKwh += thr;
    degradationCost += thr * degradationCostPerKwh;
    curtailmentCost += r.curtailmentKw * curtailmentPenaltyPerKwh * dtHours;
    totalImportKwh += r.gridImportKw * dtHours;
    totalExportKwh += r.gridExportKw * dtHours;
    totalCurtailmentKwh += r.curtailmentKw * dtHours;
  }
  const basePeakKw = Math.max(0, existingBillingPeakKw);
  const baselineDemandChargeConstant = basePeakKw * demCoeff;
  const incrementalDemandCharge = Math.max(0, peakGridKw - basePeakKw) * demCoeff;
  const totalBillingDemandCharge = peakGridKw * demCoeff;
  const terminalSlackKwh = terminalConstraintMode === 'soft' ? Math.max(0, val('s_term')) : 0;
  const terminalSlackPenaltyCost = terminalConstraintMode === 'soft' ? terminalSlackKwh * Math.max(0, terminalPenaltyPerKwh) : 0;
  const totalOperatingCost = importEnergyCost - exportRevenue + degradationCost + curtailmentCost + incrementalDemandCharge;
  const objectiveReconciledTotal = totalOperatingCost + baselineDemandChargeConstant + terminalSlackPenaltyCost;
  const rawObj = Number(solution.ObjectiveValue);
  const objectiveDiscrepancy = Math.abs(rawObj - objectiveReconciledTotal);

  const finalEnergyKwh = schedule[H - 1].energyStoredKwh;
  const unmetTerminalKwh = Math.max(0, targetE - finalEnergyKwh);

  return {
    status: solution.Status,
    feasible: true,
    solver: 'highs@1.16.1 (WASM)',
    formulation: enforceNoSimultaneous ? 'MILP (binary battery + grid mutual exclusion)' : 'LP (continuous relaxation)',
    solveMs,
    objectiveValue: round(rawObj, 4),
    objectiveReconciledTotal: round(objectiveReconciledTotal, 4),
    objectiveDiscrepancy: round(objectiveDiscrepancy, 6),
    peakGridKw: round(peakGridKw, 4),
    existingBillingPeakKw: round(basePeakKw, 4),
    costs: {
      importEnergyCost: round(importEnergyCost, 2),
      exportRevenue: round(exportRevenue, 2),
      degradationCost: round(degradationCost, 2),
      curtailmentPenaltyCost: round(curtailmentCost, 2),
      demandChargeComponent: round(incrementalDemandCharge, 2),
      incrementalDemandCharge: round(incrementalDemandCharge, 2),
      baselineDemandChargeConstant: round(baselineDemandChargeConstant, 2),
      totalBillingDemandCharge: round(totalBillingDemandCharge, 2),
      terminalSlackPenaltyCost: round(terminalSlackPenaltyCost, 2),
      totalOperatingCost: round(totalOperatingCost, 2),
      objectiveReconciledTotal: round(objectiveReconciledTotal, 2),
    },
    totals: {
      gridImportKwh: round(totalImportKwh, 3),
      gridExportKwh: round(totalExportKwh, 3),
      curtailmentKwh: round(totalCurtailmentKwh, 3),
      batteryThroughputKwh: round(throughputKwh, 3),
      equivalentFullCycles: round(throughputKwh / (2 * capacityKwh), 3),
    },
    terminal: {
      constraintMode: terminalConstraintMode,
      startSocPct: round(initialSocPct, 2),
      endSocPct: round((finalEnergyKwh / capacityKwh) * 100, 2),
      targetSocPct: round(targetSocPct, 2),
      energyDeltaKwh: round(finalEnergyKwh - initE, 3),
      targetMet: unmetTerminalKwh <= 1e-3,
      unmetTargetKwh: round(unmetTerminalKwh, 3),
    },
    validation,
    schedule: schedule.map((r) => ({
      ...r,
      genKw: round(r.genKw, 3),
      loadKw: round(r.loadKw, 3),
      chargeKw: round(r.chargeKw, 3),
      dischargeKw: round(r.dischargeKw, 3),
      batteryNetKw: round(r.batteryNetKw, 3),
      gridImportKw: round(r.gridImportKw, 3),
      gridExportKw: round(r.gridExportKw, 3),
      curtailmentKw: round(r.curtailmentKw, 3),
      energyStoredKwh: round(r.energyStoredKwh, 3),
      socPct: round(r.socPct, 2),
    })),
  };
}

/**
 * Closed-loop 24-hour rolling-horizon MPC simulation over aligned hourly series.
 * At each step t:
 *   1. Solves a `horizonHours`-step LP/MILP using ONLY forecast inputs available at t.
 *   2. Applies ONLY the first-step battery action to the REALIZED plant (`stepBatteryState`).
 *   3. Tracks realized billing-period peak, power balance, energy loss, curtailment, and costs.
 *
 * Also handles optional conservative uncertainty reserve (`reserveEnergyKwh`).
 */
export async function runRollingHorizonDispatch({
  realizedSteps, // [{ ts, genKw, loadKw, importRate, exportRate }]
  forecastProvider, // (t, horizonHours) => [{ ts, genKw, loadKw, importRate, exportRate }]
  horizonHours = 24,
  capacityKwh = 120,
  maxChargeKw = 40,
  maxDischargeKw = 40,
  minSocPct = 15,
  maxSocPct = 95,
  initialSocPct = 55,
  roundTripEfficiencyPct = 90,
  selfDischargePerHour = DEFAULT_PHYSICS_PARAMS.battery.selfDischargePerHour,
  maxGridImportKw = null,
  maxGridExportKw = null,
  exportTariffPerKwh = 0,
  degradationCostPerKwh = 1.0,
  curtailmentPenaltyPerKwh = 0.5,
  demandChargePerKwMonth = 320,
  terminalSocTargetPct = null,
  enforceNoSimultaneous = true,
  reserveEnergyKwh = 0,
  enableSymmetricSafetyGuard = false,
}) {
  const N = realizedSteps.length;
  if (!Number.isFinite(initialSocPct) || initialSocPct < minSocPct || initialSocPct > maxSocPct) {
    throw new AppError(
      400,
      'INVALID_INITIAL_SOC',
      `initialSocPct (${initialSocPct}%) must lie within allowed SoC bounds [${minSocPct}%, ${maxSocPct}%].`
    );
  }
  const oneWayEff = Math.sqrt(clamp(roundTripEfficiencyPct, 50, 99.9) / 100);
  let socPct = initialSocPct;
  let realizedPeakKw = 0;

  let totalImportKwh = 0;
  let totalExportKwh = 0;
  let totalCurtailmentKwh = 0;
  let totalThroughputKwh = 0;
  let totalLossesKwh = 0;
  let importEnergyCost = 0;
  let exportRevenue = 0;
  let degradationCost = 0;
  let curtailmentPenaltyCost = 0;
  let solverFailures = 0;
  let totalSolveMs = 0;
  let totalViolations = 0;
  const realizedGridViolations = [];
  let emergencyMitigations = 0;
  const guardSteps = [];

  const timeline = [];
  const demandMonthWeight = N / (24 * 30);
  const effectiveMaxImport = maxGridImportKw === null || maxGridImportKw === undefined ? Infinity : Number(maxGridImportKw);
  const effectiveMaxExport = maxGridExportKw === null || maxGridExportKw === undefined ? Infinity : Number(maxGridExportKw);
  const guardBatteryCfg = {
    capacityKwh,
    maxChargeKw,
    maxDischargeKw,
    maxPowerKw: Math.max(maxChargeKw, maxDischargeKw),
    minSocPct,
    maxSocPct,
    roundTripEfficiency: clamp(roundTripEfficiencyPct, 50, 99.9) / 100,
    selfDischargePerHour,
  };

  for (let t = 0; t < N; t += 1) {
    const real = realizedSteps[t];
    const remainingH = Math.min(horizonHours, N - t);
    const fcSteps = forecastProvider(t, remainingH);

    // Enforce terminal target smoothly on final remaining window; during rolling interior steps
    // keep end-of-window SoC >= initialSocPct to avoid myopic depletion.
    const plan = await solveDispatchHorizon({
      steps: fcSteps,
      capacityKwh,
      maxChargeKw,
      maxDischargeKw,
      minSocPct,
      maxSocPct,
      initialSocPct: socPct,
      roundTripEfficiencyPct,
      selfDischargePerHour,
      maxGridImportKw,
      maxGridExportKw,
      exportTariffPerKwh,
      degradationCostPerKwh,
      curtailmentPenaltyPerKwh,
      demandChargePerKwMonth,
      demandChargeWeight: demandMonthWeight,
      existingBillingPeakKw: realizedPeakKw,
      terminalSocTargetPct: terminalSocTargetPct ?? initialSocPct,
      terminalConstraintMode: 'soft',
      terminalPenaltyPerKwh: 500,
      enforceNoSimultaneous,
      reserveEnergyKwh,
    });

    totalSolveMs += plan.solveMs || 0;
    let requestedNetKw = 0;
    if (plan.feasible && plan.schedule.length > 0) {
      if (!plan.validation.valid) totalViolations += plan.validation.violations.length;
      requestedNetKw = plan.schedule[0].chargeKw - plan.schedule[0].dischargeKw;
    } else {
      solverFailures += 1;
      requestedNetKw = 0;
    }

    // Apply ONLY first-step command to realized plant
    let act;
    let netWithBatt;
    let imp;
    let exp;
    let curt;
    let mitigatedEmergency = false;

    if (enableSymmetricSafetyGuard) {
      const plannedCh = plan.feasible && plan.schedule.length > 0 ? plan.schedule[0].chargeKw : 0;
      const plannedDis = plan.feasible && plan.schedule.length > 0 ? plan.schedule[0].dischargeKw : 0;
      const g = applyRealTimeGridSafetyGuard({
        energyKwh: (socPct / 100) * capacityKwh,
        plannedChargeKw: plannedCh,
        plannedDischargeKw: plannedDis,
        realizedPvKw: real.genKw,
        realizedLoadKw: real.loadKw,
        exportCapKw: effectiveMaxExport,
        importCapKw: effectiveMaxImport,
        batteryCfg: guardBatteryCfg,
        dtHours: 1,
      });
      guardSteps.push(g);
      const netBatKw = g.chargeKw - g.dischargeKw;
      const prevE = (socPct / 100) * capacityKwh;
      const retainedE = prevE * (1 - selfDischargePerHour);
      const convLoss = Math.max(0, (g.chargeKw * (1 - oneWayEff)) + (g.dischargeKw * (1 / oneWayEff - 1)));
      socPct = (g.nextEnergyKwh / capacityKwh) * 100;
      imp = g.gridImportKw;
      exp = g.exportedKw;
      curt = g.curtailKw;
      netWithBatt = imp - exp;
      mitigatedEmergency = g.emergencyDischargeKw > 0 || g.clippedChargeKw > 0 || g.clippedDischargeKw > 0 || g.absorbedExcessKw > 0;
      if (mitigatedEmergency) emergencyMitigations += 1;
      act = {
        actualPowerKw: netBatKw,
        nextSocPct: socPct,
        energyThroughputKwh: g.chargeKw + g.dischargeKw,
        conversionLossKwh: convLoss,
        selfDischargeLossKwh: Math.max(0, prevE - retainedE),
      };
    } else {
      act = stepBatteryState({
        socPct,
        energyCapacityKwh: capacityKwh,
        ratedPowerKw: Math.max(maxChargeKw, maxDischargeKw),
        requestedNetKw: clamp(requestedNetKw, -maxDischargeKw, maxChargeKw),
        dtHours: 1,
        minSocPct,
        maxSocPct,
        chargeEfficiency: oneWayEff,
        dischargeEfficiency: oneWayEff,
        selfDischargePerHour,
      });

      // Safe corrective recourse: if realized net load deviates and breaches maxGridImportKw,
      // attempt bounded emergency battery discharge within BMS limits before flagging a violation.
      netWithBatt = real.loadKw - real.genKw + act.actualPowerKw;
      if (Number.isFinite(effectiveMaxImport) && netWithBatt > effectiveMaxImport + 1e-3) {
        const excessImportKw = netWithBatt - effectiveMaxImport;
        const emergencyReqKw = clamp(act.actualPowerKw - excessImportKw, -maxDischargeKw, maxChargeKw);
        const safeAct = stepBatteryState({
          socPct,
          energyCapacityKwh: capacityKwh,
          ratedPowerKw: Math.max(maxChargeKw, maxDischargeKw),
          requestedNetKw: emergencyReqKw,
          dtHours: 1,
          minSocPct,
          maxSocPct,
          chargeEfficiency: oneWayEff,
          dischargeEfficiency: oneWayEff,
          selfDischargePerHour,
        });
        act = safeAct;
        netWithBatt = real.loadKw - real.genKw + act.actualPowerKw;
        mitigatedEmergency = true;
        emergencyMitigations += 1;
      }

      socPct = act.nextSocPct;
      imp = Math.max(0, netWithBatt);
      const surplus = Math.max(0, -netWithBatt);
      exp = Math.min(surplus, effectiveMaxExport);
      curt = Math.max(0, surplus - exp);
    }

    if (Number.isFinite(effectiveMaxImport) && imp > effectiveMaxImport + 1e-3) {
      realizedGridViolations.push({
        hour: t,
        ts: real.ts,
        constraint: 'realized_grid_import_limit',
        observedKw: round(imp, 3),
        limitKw: round(effectiveMaxImport, 3),
        excessKw: round(imp - effectiveMaxImport, 3),
        emergencyDischargeAttempted: mitigatedEmergency,
      });
    }
    if (Number.isFinite(effectiveMaxExport) && exp > effectiveMaxExport + 1e-3) {
      realizedGridViolations.push({
        hour: t,
        ts: real.ts,
        constraint: 'realized_grid_export_limit',
        observedKw: round(exp, 3),
        limitKw: round(effectiveMaxExport, 3),
        excessKw: round(exp - effectiveMaxExport, 3),
        emergencyDischargeAttempted: false,
      });
    }

    if (imp > realizedPeakKw) realizedPeakKw = imp;
    totalImportKwh += imp;
    totalExportKwh += exp;
    totalCurtailmentKwh += curt;
    totalThroughputKwh += act.energyThroughputKwh;
    totalLossesKwh += act.conversionLossKwh;

    const impRate = Number(real.importRate ?? 8.2);
    const expRate = Number(real.exportRate ?? exportTariffPerKwh);
    importEnergyCost += imp * impRate;
    exportRevenue += exp * expRate;
    degradationCost += act.energyThroughputKwh * degradationCostPerKwh;
    curtailmentPenaltyCost += curt * curtailmentPenaltyPerKwh;

    timeline.push({
      ts: real.ts,
      genKw: round(real.genKw, 2),
      loadKw: round(real.loadKw, 2),
      batteryKw: round(act.actualPowerKw, 2),
      gridImportKw: round(imp, 2),
      gridExportKw: round(exp, 2),
      curtailmentKw: round(curt, 2),
      socPct: round(socPct, 2),
      importRate: impRate,
    });
  }

  const demandChargeCost = realizedPeakKw * demandChargePerKwMonth * demandMonthWeight;
  const totalOperatingCost = importEnergyCost - exportRevenue + degradationCost + curtailmentPenaltyCost + demandChargeCost;
  const targetPct = terminalSocTargetPct ?? initialSocPct;
  const startE = (initialSocPct / 100) * capacityKwh;
  const endE = (socPct / 100) * capacityKwh;
  const targetE = (targetPct / 100) * capacityKwh;
  const unmetTerminalKwh = Math.max(0, targetE - endE);

  return {
    solver: 'highs@1.16.1 (WASM)',
    formulation: enforceNoSimultaneous ? 'MILP (binary charge/discharge exclusion)' : 'LP (continuous relaxation)',
    horizonHours,
    stepsEvaluated: N,
    solverFailures,
    validationViolations: totalViolations,
    realizedLimitsRespected: realizedGridViolations.length === 0,
    realizedGridViolationCount: realizedGridViolations.length,
    realizedGridViolations,
    emergencyMitigations,
    ...(enableSymmetricSafetyGuard ? { safetyGuard: { enabled: true, ...summarizeSafetyGuardMetrics(guardSteps) } } : {}),
    totalSolveMs: round(totalSolveMs, 1),
    meanSolveMsPerStep: round(totalSolveMs / Math.max(1, N), 2),
    reserveEnergyKwh,
    peakGridKw: round(realizedPeakKw, 3),
    totals: {
      gridImportKwh: round(totalImportKwh, 2),
      gridExportKwh: round(totalExportKwh, 2),
      curtailmentKwh: round(totalCurtailmentKwh, 2),
      batteryThroughputKwh: round(totalThroughputKwh, 2),
      conversionLossesKwh: round(totalLossesKwh, 2),
      equivalentFullCycles: round(totalThroughputKwh / (2 * capacityKwh), 3),
    },
    costs: {
      importEnergyCost: round(importEnergyCost, 2),
      exportRevenue: round(exportRevenue, 2),
      degradationCost: round(degradationCost, 2),
      curtailmentPenaltyCost: round(curtailmentPenaltyCost, 2),
      demandChargeCost: round(demandChargeCost, 2),
      totalOperatingCost: round(totalOperatingCost, 2),
    },
    terminal: {
      startSocPct: round(initialSocPct, 2),
      endSocPct: round(socPct, 2),
      targetSocPct: round(targetPct, 2),
      energyDeltaKwh: round(endE - startE, 3),
      targetMet: unmetTerminalKwh <= 0.1,
      unmetTargetKwh: round(unmetTerminalKwh, 3),
    },
    timeline,
  };
}

/**
 * Convenience DB-backed optimization handler for `POST /api/storage/optimize`.
 * Compares Baseline (no storage), Rule-Based baseline, Forecast-Aware Rolling MILP
 * (using simple persistence/seasonal-naive operational forecast without future leakage),
 * and Perfect-Foresight Oracle MILP (explicitly marked non-operational).
 */
export async function runDbStorageOptimization(db, params = {}) {
  const settings = getSettings(db);
  const windowHours = clamp(Number(params.windowHours ?? 72), 24, 168);
  const capacityKwh = clamp(Number(params.batteryCapacityKwh ?? 120), 10, 2000);
  const maxPowerKw = clamp(Number(params.maxPowerKw ?? 40), 5, 1000);
  const minSocPct = clamp(Number(params.minSocPct ?? 15), 5, 45);
  const maxSocPct = clamp(Number(params.maxSocPct ?? 95), 55, 100);
  if (minSocPct >= maxSocPct) {
    throw new AppError(400, 'INVALID_SOC_BOUNDS', `minSocPct (${minSocPct}%) must be less than maxSocPct (${maxSocPct}%).`);
  }
  const initialSocPct = Number(params.initialSocPct ?? 55);
  if (!Number.isFinite(initialSocPct) || initialSocPct < minSocPct || initialSocPct > maxSocPct) {
    throw new AppError(
      400,
      'INVALID_INITIAL_SOC',
      `initialSocPct (${initialSocPct}%) must lie within allowed SoC bounds [${minSocPct}%, ${maxSocPct}%].`
    );
  }
  const roundTripEfficiencyPct = clamp(Number(params.roundTripEfficiencyPct ?? 90), 70, 98);
  const tariffMode = params.tariffMode === 'flat' ? 'flat' : 'tou';
  const exportTariffPerKwh = clamp(Number(params.exportTariffPerKwh ?? 0), 0, 50);
  const degradationCostPerKwh = clamp(Number(params.degradationCostPerKwh ?? 1.0), 0, 50);
  const curtailmentPenaltyPerKwh = clamp(Number(params.curtailmentPenaltyPerKwh ?? 0.5), 0, 50);
  const horizonHours = clamp(Number(params.horizonHours ?? 24), 6, 48);
  const enforceNoSimultaneous = params.enforceNoSimultaneous !== undefined ? Boolean(params.enforceNoSimultaneous) : true;
  const maxUsableReserve = ((maxSocPct - minSocPct) / 100) * capacityKwh;
  const reserveEnergyKwh = clamp(Number(params.reserveEnergyKwh ?? 0), 0, maxUsableReserve);
  const terminalSocTargetPct = params.terminalSocTargetPct === undefined || params.terminalSocTargetPct === null || params.terminalSocTargetPct === ''
    ? initialSocPct
    : Number(params.terminalSocTargetPct);
  const enableSymmetricSafetyGuard = Boolean(params.enableSymmetricSafetyGuard);
  if (!Number.isFinite(terminalSocTargetPct) || terminalSocTargetPct < minSocPct || terminalSocTargetPct > maxSocPct) {
    throw new AppError(
      400,
      'INVALID_TERMINAL_SOC',
      `terminalSocTargetPct (${terminalSocTargetPct}%) must lie within allowed SoC bounds [${minSocPct}%, ${maxSocPct}%].`
    );
  }
  const maxGridImportKw = params.maxGridImportKw !== undefined && params.maxGridImportKw !== null && params.maxGridImportKw !== ''
    ? clamp(Number(params.maxGridImportKw), 10, 5000)
    : null;
  const maxGridExportKw = params.maxGridExportKw !== undefined && params.maxGridExportKw !== null && params.maxGridExportKw !== ''
    ? clamp(Number(params.maxGridExportKw), 0, 5000)
    : null;

  const alignedRow = db.prepare(`
    SELECT MAX(hour_ts) AS max_ts FROM (
      SELECT substr(t.ts, 1, 13) || ':00:00.000Z' AS hour_ts,
             SUM(CASE WHEN a.type IN ('solar','wind') THEN 1 ELSE 0 END) AS gen_cnt,
             SUM(CASE WHEN a.type = 'load' THEN 1 ELSE 0 END) AS load_cnt
      FROM telemetry t
      INNER JOIN assets a ON a.id = t.asset_id
      GROUP BY hour_ts
      HAVING gen_cnt > 0 AND load_cnt > 0
    )
  `).get();
  const maxTs = alignedRow?.max_ts;
  if (!maxTs) {
    return { error: 'No aligned telemetry data available for optimization.' };
  }

  // Load 24h extra history before window start for causal 24h-seasonal-naive forecasts
  const evalStartMs = Date.parse(maxTs) - (windowHours - 1) * 3_600_000;
  const histStartIso = new Date(evalStartMs - 24 * 3_600_000).toISOString();
  const allRows = db.prepare(`
    SELECT
      substr(t.ts, 1, 13) || ':00:00.000Z' AS hour_ts,
      SUM(CASE WHEN a.type IN ('solar','wind') THEN t.power_kw ELSE 0 END) AS gen_kw,
      SUM(CASE WHEN a.type = 'load' THEN t.power_kw ELSE 0 END) AS load_kw
    FROM telemetry t
    INNER JOIN assets a ON a.id = t.asset_id
    WHERE t.ts >= ? AND t.ts <= ?
    GROUP BY hour_ts
    ORDER BY hour_ts ASC
  `).all(histStartIso, maxTs);

  const byMs = new Map();
  for (const r of allRows) {
    byMs.set(Date.parse(r.hour_ts), { genKw: Number(r.gen_kw || 0), loadKw: Number(r.load_kw || 0) });
  }

  const evalRows = allRows.filter((r) => Date.parse(r.hour_ts) >= evalStartMs);
  const realizedSteps = evalRows.map((r) => {
    const rate = tariffMode === 'flat' ? settings.flatTariffPerKwh : getTouRate(r.hour_ts, settings).rate;
    return {
      ts: r.hour_ts,
      genKw: Number(r.gen_kw || 0),
      loadKw: Number(r.load_kw || 0),
      importRate: rate,
      exportRate: exportTariffPerKwh,
    };
  });

  // 1. Baseline (no storage)
  let baseImportKwh = 0;
  let baseExportKwh = 0;
  let baseCurtKwh = 0;
  let basePeakKw = 0;
  let baseImpCost = 0;
  let baseExpRev = 0;
  const effMaxExp = maxGridExportKw === null ? Infinity : maxGridExportKw;
  for (const s of realizedSteps) {
    const net = s.loadKw - s.genKw;
    const imp = Math.max(0, net);
    const surplus = Math.max(0, -net);
    const exp = Math.min(surplus, effMaxExp);
    const curt = Math.max(0, surplus - exp);
    baseImportKwh += imp;
    baseExportKwh += exp;
    baseCurtKwh += curt;
    if (imp > basePeakKw) basePeakKw = imp;
    baseImpCost += imp * s.importRate;
    baseExpRev += exp * s.exportRate;
  }
  const baseDemCost = basePeakKw * settings.demandChargePerKwMonth * (realizedSteps.length / (24 * 30));
  const baseCurtCost = baseCurtKwh * curtailmentPenaltyPerKwh;
  const baseTotalCost = baseImpCost - baseExpRev + baseCurtCost + baseDemCost;

  const commonOpts = {
    horizonHours,
    capacityKwh,
    maxChargeKw: maxPowerKw,
    maxDischargeKw: maxPowerKw,
    minSocPct,
    maxSocPct,
    initialSocPct,
    roundTripEfficiencyPct,
    maxGridImportKw,
    maxGridExportKw,
    exportTariffPerKwh,
    degradationCostPerKwh,
    curtailmentPenaltyPerKwh,
    demandChargePerKwMonth: settings.demandChargePerKwMonth,
    terminalSocTargetPct,
    enforceNoSimultaneous,
    reserveEnergyKwh,
    enableSymmetricSafetyGuard,
  };

  // 2. Causal Forecast-Aware Rolling MILP:
  //    Uses causal `weather_forecasts` (strictly matching `siteId`, freshness `maxForecastAgeHours`,
  //    and geographic proximity `maxSiteDistanceKm` — NEVER mixing sites or climatology!).
  //    Distinguishes: full_causal_nwp | partial_causal_nwp_with_fallback |
  //    causal_seasonal_naive_fallback | no_valid_forecast.
  const siteId = typeof params.siteId === 'string' && params.siteId.trim() ? params.siteId.trim() : 'default_site';
  const maxForecastAgeHours = clamp(Number(params.maxForecastAgeHours ?? 48), 1, 720);
  const maxSiteDistanceKm = clamp(Number(params.maxSiteDistanceKm ?? 50), 1, 500);
  const siteLat = params.siteLatitude !== undefined ? params.siteLatitude : settings.site?.latitude;
  const siteLon = params.siteLongitude !== undefined ? params.siteLongitude : settings.site?.longitude;
  const hasSiteCoords = siteLat !== null && siteLat !== undefined && siteLon !== null && siteLon !== undefined
    && Number.isFinite(Number(siteLat)) && Number.isFinite(Number(siteLon));

  const genAssets = db.prepare("SELECT type, rated_capacity_kw FROM assets WHERE type IN ('solar', 'wind')").all();
  const solarCapKw = genAssets.filter((a) => a.type === 'solar').reduce((s, a) => s + Number(a.rated_capacity_kw || 0), 0);
  const windCapKw = genAssets.filter((a) => a.type === 'wind').reduce((s, a) => s + Number(a.rated_capacity_kw || 0), 0);

  let nwpPointsUsed = 0;
  let fallbackPointsUsed = 0;
  let noHistoryPoints = 0;
  let totalForecastPoints = 0;
  let rejectedStaleCount = 0;
  let rejectedCoordMismatchCount = 0;
  let maxObservedDistanceKm = 0;
  let coordVerifiedCount = 0;
  let coordMissingOnForecastCount = 0;
  const nwpModelsUsed = new Set();
  const nwpSourcesUsed = new Set();
  const issuedAtUsed = new Set();
  const hasAnySiteNwp = Boolean(
    db.prepare('SELECT 1 AS ok FROM weather_forecasts WHERE site_id = ? LIMIT 1').get(siteId)
  );

  const rollingForecast = await runRollingHorizonDispatch({
    realizedSteps,
    ...commonOpts,
    forecastProvider: (t, h) => {
      const originTs = realizedSteps[t].ts;
      const originMs = Date.parse(originTs);
      const out = [];
      for (let k = 0; k < h; k += 1) {
        const targetTs = realizedSteps[t + k].ts;
        const targetMs = Date.parse(targetTs);
        // Causal fallback lookup: strictly most recent same-hour-of-day <= originMs
        let refMs = targetMs - 24 * 3_600_000;
        while (refMs > originMs) refMs -= 24 * 3_600_000;
        const histRef = byMs.get(refMs) || null;
        const ref = histRef || { genKw: realizedSteps[t].genKw, loadKw: realizedSteps[t].loadKw };
        let fcGenKw = ref.genKw;
        let usedNwpThisPoint = false;
        totalForecastPoints += 1;

        if (hasAnySiteNwp) {
          // Fetch latest causal forecast (issued_at <= originTs), then enforce freshness & coordinates explicitly
          const nwp = getCausalForecast(db, {
            siteId,
            validAt: targetTs,
            model: params.nwpModel || null,
            maxIssuedAt: originTs,
          });
          if (nwp) {
            const issuedMs = Date.parse(nwp.issuedAt);
            const ageHours = (originMs - issuedMs) / 3_600_000;
            let coordOk = true;
            if (ageHours > maxForecastAgeHours) {
              rejectedStaleCount += 1;
            } else {
              const hasFcCoords = nwp.latitude !== null && nwp.latitude !== undefined
                && nwp.longitude !== null && nwp.longitude !== undefined
                && Number.isFinite(Number(nwp.latitude)) && Number.isFinite(Number(nwp.longitude));
              if (hasSiteCoords && hasFcCoords) {
                const distKm = haversineDistanceKm(Number(siteLat), Number(siteLon), Number(nwp.latitude), Number(nwp.longitude));
                if (distKm > maxObservedDistanceKm) maxObservedDistanceKm = distKm;
                if (distKm > maxSiteDistanceKm) {
                  coordOk = false;
                  rejectedCoordMismatchCount += 1;
                } else {
                  coordVerifiedCount += 1;
                }
              } else if (!hasFcCoords) {
                coordMissingOnForecastCount += 1;
              }

              if (coordOk) {
                const irr = nwp.ghiInstantWm2 ?? nwp.irradianceWm2;
                const tempC = Number.isFinite(nwp.ambientTempC) ? nwp.ambientTempC : 25;
                const windMs = Number.isFinite(nwp.windSpeedMs) ? nwp.windSpeedMs : null;
                let physGen = 0;
                let usedAny = false;
                if (solarCapKw > 0 && Number.isFinite(irr)) {
                  physGen += computeSolarPowerKw({ ratedCapacityKw: solarCapKw, irradianceWm2: irr, ambientTempC: tempC }).powerKw;
                  usedAny = true;
                }
                if (windCapKw > 0 && windMs !== null) {
                  physGen += computeWindPowerKw({ ratedCapacityKw: windCapKw, windSpeedMs: windMs, ambientTempC: tempC }).powerKw;
                  usedAny = true;
                }
                if (usedAny) {
                  fcGenKw = physGen;
                  usedNwpThisPoint = true;
                  nwpPointsUsed += 1;
                  nwpModelsUsed.add(nwp.model);
                  nwpSourcesUsed.add(nwp.source);
                  issuedAtUsed.add(nwp.issuedAt);
                }
              }
            }
          }
        }

        if (!usedNwpThisPoint) {
          if (histRef) fallbackPointsUsed += 1;
          else noHistoryPoints += 1;
        }

        out.push({
          ts: targetTs,
          genKw: fcGenKw,
          loadKw: ref.loadKw,
          importRate: realizedSteps[t + k].importRate,
          exportRate: realizedSteps[t + k].exportRate,
        });
      }
      return out;
    },
  });

  const nwpCoveragePct = totalForecastPoints > 0 ? round((nwpPointsUsed / totalForecastPoints) * 100, 1) : 0;
  let forecastMode;
  let forecastBasis;
  if (totalForecastPoints === 0 || (nwpPointsUsed === 0 && fallbackPointsUsed === 0 && noHistoryPoints >= totalForecastPoints)) {
    forecastMode = 'no_valid_forecast';
    forecastBasis = 'no_valid_forecast';
  } else if (nwpPointsUsed === totalForecastPoints) {
    forecastMode = 'full_causal_nwp';
    forecastBasis = 'causal_nwp_weather_forecasts_plus_naive_load';
  } else if (nwpPointsUsed > 0) {
    forecastMode = 'partial_causal_nwp_with_fallback';
    forecastBasis = 'partial_causal_nwp_with_fallback';
  } else {
    forecastMode = 'causal_seasonal_naive_fallback';
    forecastBasis = 'causal_24h_seasonal_naive_no_future_leakage';
  }
  const usedNwp = nwpPointsUsed > 0;

  let coordValidationStatus = 'no_nwp_rows';
  if (hasAnySiteNwp) {
    if (!hasSiteCoords) coordValidationStatus = 'unconfigured_site_coords';
    else if (rejectedCoordMismatchCount > 0 && coordVerifiedCount === 0) coordValidationStatus = 'mismatch_rejected';
    else if (rejectedCoordMismatchCount > 0) coordValidationStatus = 'partial_mismatch_rejected';
    else if (coordVerifiedCount > 0) coordValidationStatus = 'verified';
    else if (coordMissingOnForecastCount > 0) coordValidationStatus = 'unconfigured_forecast_coords';
  }
  const sortedIssuedAt = [...issuedAtUsed].sort();
  const maxIssuedShown = 25;

  // 3. Perfect-Foresight Oracle MILP Upper Bound (EXPLICITLY NOT OPERATIONAL!)
  const oracle = await solveDispatchHorizon({
    steps: realizedSteps,
    capacityKwh,
    maxChargeKw: maxPowerKw,
    maxDischargeKw: maxPowerKw,
    minSocPct,
    maxSocPct,
    initialSocPct,
    roundTripEfficiencyPct,
    maxGridImportKw,
    maxGridExportKw,
    exportTariffPerKwh,
    degradationCostPerKwh,
    curtailmentPenaltyPerKwh,
    demandChargePerKwMonth: settings.demandChargePerKwMonth,
    demandChargeWeight: realizedSteps.length / (24 * 30),
    terminalSocTargetPct,
    enforceNoSimultaneous,
    reserveEnergyKwh,
  });

  return {
    solver: 'highs@1.16.1 (WASM, MIT)',
    config: {
      windowHours: realizedSteps.length,
      horizonHours,
      batteryCapacityKwh: capacityKwh,
      maxPowerKw,
      minSocPct,
      maxSocPct,
      initialSocPct,
      terminalSocTargetPct,
      roundTripEfficiencyPct,
      tariffMode,
      exportTariffPerKwh,
      degradationCostPerKwh,
      curtailmentPenaltyPerKwh,
      demandChargePerKwMonth: settings.demandChargePerKwMonth,
      reserveEnergyKwh,
      enforceNoSimultaneous,
      enableSymmetricSafetyGuard,
      currency: settings.currency,
      currencySymbol: settings.currencySymbol,
    },
    baselineNoStorage: {
      peakGridKw: round(basePeakKw, 3),
      gridImportKwh: round(baseImportKwh, 2),
      gridExportKwh: round(baseExportKwh, 2),
      curtailmentKwh: round(baseCurtKwh, 2),
      totalOperatingCost: round(baseTotalCost, 2),
    },
    rollingForecastMilp: {
      isOracleDiagnostic: false,
      siteId,
      forecastBasis,
      weatherContext: {
        siteId,
        forecastMode,
        usedCausalNwp: usedNwp,
        totalHorizonHours: totalForecastPoints,
        nwpCoveredHours: nwpPointsUsed,
        fallbackHours: fallbackPointsUsed + noHistoryPoints,
        totalForecastPoints,
        nwpPointsUsed,
        fallbackPointsUsed: fallbackPointsUsed + noHistoryPoints,
        nwpCoveragePct,
        models: [...nwpModelsUsed].sort(),
        sources: [...nwpSourcesUsed].sort(),
        issuedAtTimestamps: sortedIssuedAt.slice(-maxIssuedShown),
        issuedAtRunCount: sortedIssuedAt.length,
        maxForecastAgeHours,
        maxSiteDistanceKm,
        rejectedStaleCount,
        rejectedCoordMismatchCount,
        maxObservedDistanceKm: coordVerifiedCount > 0 || rejectedCoordMismatchCount > 0 ? round(maxObservedDistanceKm, 2) : null,
        coordValidationStatus,
      },
      ...rollingForecast,
      costSavedVsBaseline: round(baseTotalCost - rollingForecast.costs.totalOperatingCost, 2),
    },
    perfectForesightOracle: {
      isOracleDiagnostic: true,
      warning: 'DIAGNOSTIC UPPER BOUND ONLY — NOT OPERATIONAL. Uses future realized generation and load unavailable at decision time.',
      ...oracle,
      costSavedVsBaseline: oracle.feasible ? round(baseTotalCost - oracle.costs.totalOperatingCost, 2) : null,
    },
    economicAssumptions: [
      `Export tariff default: ${settings.currencySymbol}${exportTariffPerKwh}/kWh (configurable; ₹0/kWh reflects zero net-metering credit).`,
      `Battery degradation cost: ${settings.currencySymbol}${degradationCostPerKwh}/kWh throughput (demonstration assumption; run sensitivity sweep to examine cycling impact).`,
      `Curtailment penalty: ${settings.currencySymbol}${curtailmentPenaltyPerKwh}/kWh spilled renewable energy (represents opportunity/obligation cost; binary MILP variables prevent artificial loss-burning).`,
      `Demand charge amortized over window (${realizedSteps.length}h / 720h) and anchored to realized billing-period peak.`,
    ],
  };
}
