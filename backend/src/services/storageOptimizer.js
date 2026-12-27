import { clamp, round, stepBatteryState } from './physics.js';
import { getSettings } from './telemetry.js';

/**
 * Determine Time-of-Use tariff rate (per kWh) based on site local hour (IST default +5.5h).
 */
export function getTouRate(tsIso, settings) {
  const d = new Date(tsIso);
  const localHour = (d.getUTCHours() + d.getUTCMinutes() / 60 + 5.5) % 24;
  // Morning peak 08:00-11:00 and evening peak 18:00-22:00
  if ((localHour >= 8 && localHour < 11) || (localHour >= 18 && localHour < 22)) {
    return { band: 'peak', rate: settings.touPeakRatePerKwh };
  }
  // Off-peak night 22:00-06:00
  if (localHour >= 22 || localHour < 6) {
    return { band: 'off_peak', rate: settings.touOffPeakRatePerKwh };
  }
  return { band: 'shoulder', rate: settings.touShoulderRatePerKwh };
}

/**
 * Intelligent Battery BMS & Renewable Distribution Optimizer.
 * Compares Baseline (no storage) vs. Rule-Optimal Dispatch over aligned historical hourly data:
 *   1. Stores surplus solar/wind energy that would otherwise be curtailed/exported.
 *   2. Optionally pre-charges from off-peak grid when tariff is low (toggleable).
 *   3. Discharges during evening/morning peak & deficit windows to shave peak grid demand.
 *   4. Strictly enforces SoC floor/ceiling, C-rate power limits, and round-trip efficiency.
 */
export function runStorageSimulation(db, params = {}) {
  const settings = getSettings(db);
  const windowHours = clamp(Number(params.windowHours ?? 168), 24, 720);
  const capacityKwh = clamp(Number(params.batteryCapacityKwh ?? 120), 10, 2000);
  const maxPowerKw = clamp(Number(params.maxPowerKw ?? 40), 5, 1000);
  const minSocPct = clamp(Number(params.minSocPct ?? 15), 5, 45);
  const maxSocPct = clamp(Number(params.maxSocPct ?? 95), 55, 100);
  const roundTripEff = clamp(Number(params.roundTripEfficiencyPct ?? 90), 70, 98) / 100;
  const oneWayEff = Math.sqrt(roundTripEff);
  const peakShaveTargetKw = params.peakShaveTargetKw !== undefined && params.peakShaveTargetKw !== null && params.peakShaveTargetKw !== ''
    ? clamp(Number(params.peakShaveTargetKw), 5, 500)
    : null;
  const enableOffPeakCharge = Boolean(params.enableOffPeakCharge ?? true);
  const tariffMode = params.tariffMode === 'flat' ? 'flat' : 'tou';
  const capexPerKwh = clamp(Number(params.capexPerKwh ?? 26000), 5000, 100000);

  // Anchor to latest hour with aligned generation+load data so isolated uploads never collapse simulation window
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
  const latestRow = db.prepare('SELECT MAX(ts) AS max_ts FROM telemetry').get();
  const maxTs = alignedRow?.max_ts || latestRow?.max_ts;
  const fromTs = maxTs ? new Date(Date.parse(maxTs) - (windowHours - 1) * 3_600_000).toISOString() : null;

  const rows = fromTs
    ? db.prepare(`
        SELECT
          substr(t.ts, 1, 13) || ':00:00.000Z' AS hour_ts,
          SUM(CASE WHEN a.type IN ('solar','wind') THEN t.power_kw ELSE 0 END) AS gen_kw,
          SUM(CASE WHEN a.type = 'load' THEN t.power_kw ELSE 0 END) AS load_kw
        FROM telemetry t
        INNER JOIN assets a ON a.id = t.asset_id
        WHERE t.ts >= ? AND t.ts <= ?
        GROUP BY hour_ts
        ORDER BY hour_ts ASC
      `).all(fromTs, maxTs)
    : [];

  if (rows.length === 0) {
    return { error: 'No aligned telemetry data available for simulation.' };
  }

  const initialSocPct = clamp(Number(params.initialSocPct ?? 55), minSocPct, maxSocPct);
  let socPct = initialSocPct;
  // Pre-compute baseline peak grid import so uncapped off-peak charging never creates a new demand spike
  const observedBaselinePeakKw = rows.reduce(
    (mx, row) => Math.max(mx, Math.max(0, Number(row.load_kw || 0) - Number(row.gen_kw || 0))),
    0
  );
  const effectiveDemandCapKw = peakShaveTargetKw !== null ? peakShaveTargetKw : observedBaselinePeakKw;
  let baseImportKwh = 0;
  let baseExportKwh = 0;
  let basePeakGridKw = 0;
  let baseEnergyCost = 0;

  let optImportKwh = 0;
  let optExportKwh = 0;
  let optPeakGridKw = 0;
  let optEnergyCost = 0;
  let totalThroughputKwh = 0;
  let totalLossesKwh = 0;

  const timeline = rows.map((row) => {
    const gen = Number(row.gen_kw || 0);
    const load = Number(row.load_kw || 0);
    const netNoStorage = load - gen; // + = grid import, - = surplus renewable
    const tou = getTouRate(row.hour_ts, settings);
    const rate = tariffMode === 'flat' ? settings.flatTariffPerKwh : tou.rate;

    // Baseline (no storage)
    const bImport = Math.max(0, netNoStorage);
    const bExport = Math.max(0, -netNoStorage);
    baseImportKwh += bImport;
    baseExportKwh += bExport;
    if (bImport > basePeakGridKw) basePeakGridKw = bImport;
    baseEnergyCost += bImport * rate;

    // Dispatch rule for optimized storage
    let reqBattKw = 0; // +charge, -discharge
    if (netNoStorage < 0) {
      // Absorb surplus renewable generation first
      reqBattKw = -netNoStorage;
    } else if (peakShaveTargetKw !== null && netNoStorage > peakShaveTargetKw) {
      // Discharge aggressively to cap grid demand at target
      reqBattKw = -(netNoStorage - peakShaveTargetKw);
    } else if (tariffMode === 'tou' && tou.band === 'peak') {
      // Cover peak-tariff deficit with stored renewable/off-peak energy
      reqBattKw = -netNoStorage;
    } else if (tariffMode === 'tou' && tou.band === 'off_peak' && enableOffPeakCharge && socPct < 70) {
      // Pre-charge during cheap off-peak window ONLY up to headroom below demand cap
      // (prevents creating a new off-peak demand spike even when peakShaveTargetKw is omitted!)
      const capHeadroomKw = Math.max(0, effectiveDemandCapKw - netNoStorage);
      reqBattKw = Math.min(maxPowerKw * 0.45, ((70 - socPct) / 100) * capacityKwh, capHeadroomKw);
    } else if (tariffMode === 'flat') {
      // Self-consumption mode: discharge to minimize grid import
      reqBattKw = -netNoStorage;
    }

    const step = stepBatteryState({
      socPct,
      energyCapacityKwh: capacityKwh,
      ratedPowerKw: maxPowerKw,
      requestedNetKw: reqBattKw,
      dtHours: 1,
      minSocPct,
      maxSocPct,
      chargeEfficiency: oneWayEff,
      dischargeEfficiency: oneWayEff,
    });

    socPct = step.nextSocPct;
    totalThroughputKwh += step.energyThroughputKwh;
    totalLossesKwh += step.conversionLossKwh;

    const netWithBatt = netNoStorage + step.actualPowerKw;
    const oImport = Math.max(0, netWithBatt);
    const oExport = Math.max(0, -netWithBatt);
    optImportKwh += oImport;
    optExportKwh += oExport;
    if (oImport > optPeakGridKw) optPeakGridKw = oImport;
    optEnergyCost += oImport * rate;

    return {
      ts: row.hour_ts,
      tariffBand: tou.band,
      renewableKw: round(gen, 2),
      loadKw: round(load, 2),
      baselineGridKw: round(bImport, 2),
      optimizedGridKw: round(oImport, 2),
      batteryKw: round(step.actualPowerKw, 2),
      socPct: round(socPct, 1),
    };
  });

  // Scale demand charge and annual projection cleanly
  const windowDays = rows.length / 24;
  const annualScale = 365 / Math.max(1, windowDays);
  const peakReductionKw = round(Math.max(0, basePeakGridKw - optPeakGridKw), 2);
  const demandSavingPerMonth = peakReductionKw * settings.demandChargePerKwMonth;
  const windowDemandScale = windowDays / 30;
  const baseTotalCost = baseEnergyCost + basePeakGridKw * settings.demandChargePerKwMonth * windowDemandScale;
  const optTotalCost = optEnergyCost + optPeakGridKw * settings.demandChargePerKwMonth * windowDemandScale;
  const windowSavings = baseTotalCost - optTotalCost;
  const annualizedSavings = windowSavings * annualScale;
  const totalCapex = capacityKwh * capexPerKwh;
  const simplePaybackYears = annualizedSavings > 1 ? round(totalCapex / annualizedSavings, 1) : null;
  const equivalentCycles = round(totalThroughputKwh / (2 * capacityKwh), 2);
  const co2SavedKg = round((baseImportKwh - optImportKwh) * settings.gridEmissionFactorKgPerKwh, 1);
  const curtailmentAvoidedKwh = round(Math.max(0, baseExportKwh - optExportKwh), 1);
  const terminalEnergyDeltaKwh = round(((socPct - initialSocPct) / 100) * capacityKwh, 2);
  const socAdjustedCostSavings = round(windowSavings + terminalEnergyDeltaKwh * settings.flatTariffPerKwh, 0);

  return {
    config: {
      windowHours: rows.length,
      batteryCapacityKwh: capacityKwh,
      maxPowerKw,
      minSocPct,
      maxSocPct,
      roundTripEfficiencyPct: round(roundTripEff * 100, 1),
      tariffMode,
      enableOffPeakCharge,
      peakShaveTargetKw,
      capexPerKwh,
      currency: settings.currency,
      currencySymbol: settings.currencySymbol,
    },
    baseline: {
      gridImportKwh: round(baseImportKwh, 1),
      curtailmentOrExportKwh: round(baseExportKwh, 1),
      peakGridKw: round(basePeakGridKw, 2),
      energyCost: round(baseEnergyCost, 0),
      totalCost: round(baseTotalCost, 0),
    },
    optimized: {
      gridImportKwh: round(optImportKwh, 1),
      curtailmentOrExportKwh: round(optExportKwh, 1),
      peakGridKw: round(optPeakGridKw, 2),
      energyCost: round(optEnergyCost, 0),
      totalCost: round(optTotalCost, 0),
      batteryThroughputKwh: round(totalThroughputKwh, 1),
      conversionLossesKwh: round(totalLossesKwh, 1),
      equivalentFullCycles: equivalentCycles,
    },
    impact: {
      peakReductionKw,
      gridImportReductionKwh: round(baseImportKwh - optImportKwh, 1),
      curtailmentAvoidedKwh,
      costSavedWindow: round(windowSavings, 0),
      socAdjustedCostSavings,
      terminalSocStartPct: round(initialSocPct, 1),
      terminalSocEndPct: round(socPct, 1),
      terminalEnergyDeltaKwh,
      demandChargeSavedPerMonth: round(demandSavingPerMonth, 0),
      annualizedCostSavings: round(annualizedSavings, 0),
      estimatedCapex: round(totalCapex, 0),
      simplePaybackYears,
      co2AvoidedAdditionalKg: co2SavedKg,
    },
    assumptions: [
      'Hourly resolution averages intra-hour spikes; 15-minute utility demand meters may observe higher momentary peaks.',
      'Energy conservation enforced: E(t+1) = E(t) + η_c·P_chg - P_dis/η_d with η_c = η_d = √(round-trip efficiency).',
      'Battery degradation is proxied by equivalent full cycles (throughput ÷ 2·capacity); calendar aging not modeled.',
      'Simple payback excludes inverter replacement, O&M, tax incentives, and discount rate (NPV).',
    ],
    timeline: timeline.slice(-168),
  };
}
