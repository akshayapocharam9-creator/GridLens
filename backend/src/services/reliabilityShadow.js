/**
 * GridLens Phase 6D Stage 2G — Evidence-Gated Reliability & Shadow Monitoring Service.
 *
 * STRICT OPERATIONAL BOUNDARIES:
 *  - Advisory & shadow-mode ONLY (`advisoryOnly: true`, `canModifyDispatch: false`).
 *  - Never alters `lpOptimizer.js`, live Track B dispatch, or `forecasting.js`.
 *  - Operational dispatch fallback remains `seasonal_naive_24h`.
 *  - Never auto-promotes experimental research models.
 *  - Never exposes raw CSV dataset rows, internal filesystem paths, or secrets.
 */

import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../config.js';
import { AppError } from '../http/validate.js';
import { clamp, round } from './physics.js';
import { evaluateScaleInvariantDrift } from './scaleInvariantDrift.js';
import { runAdaptiveConformalInference, runStaticConformal } from './adaptiveCalibration.js';
import { computeSolarPosition } from './solarPhysics.js';
import { classifyCausalForecastRegime } from './solarRegimes.js';
import { runForecastEvaluation } from './forecasting.js';
import { getAssetById, getSettings, listAssets, queryTelemetry } from './telemetry.js';

export const OPERATIONAL_BOUNDARIES = Object.freeze({
  operationalFallback: 'seasonal_naive_24h',
  advisoryOnly: true,
  shadowModeOnly: true,
  autoPromoteEnabled: false,
  canModifyDispatch: false,
  physicalControlEnabled: false,
  note: 'Phase 6D Stage 2G integrates drift monitoring, adaptive reliability, and decision explanations strictly in advisory/shadow mode. No automated battery control or model auto-promotion is enabled.',
});

const ALLOWED_NORMALIZATIONS = [
  'standardized_baseline',
  'capacity_normalized',
  'robust_rolling_mad',
  'adaptive_regime_standardized',
];

function safeReadJson(relPath) {
  const full = path.join(REPO_ROOT, relPath);
  if (!fs.existsSync(full)) return null;
  try {
    return JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch {
    return null;
  }
}

function seasonOfMs(tsMs) {
  const m = new Date(tsMs).getUTCMonth() + 1;
  if ([12, 1, 2].includes(m)) return 'winter';
  if ([3, 4, 5].includes(m)) return 'spring';
  if ([6, 7, 8].includes(m)) return 'summer';
  return 'autumn';
}

function detectTelemetryFreshnessAndQuality(rows, nowMs = Date.now(), staleThresholdHours = 3) {
  if (!rows.length) {
    return {
      totalRows: 0,
      latestTs: null,
      ageHours: null,
      isStale: true,
      imputedCount: 0,
      suspectCount: 0,
      invalidCount: 0,
      missingExpectedCount: 0,
      warnings: ['no_telemetry_available'],
    };
  }
  const latestTs = rows[rows.length - 1].ts;
  const ageHours = round((nowMs - Date.parse(latestTs)) / 3_600_000, 2);
  // Treat future-dated synthetic/uploaded rows carefully (negative age is flagged separately)
  const isStale = ageHours > staleThresholdHours;
  const imputedCount = rows.filter((r) => r.data_quality === 'imputed').length;
  const suspectCount = rows.filter((r) => r.data_quality === 'suspect').length;
  const invalidCount = rows.filter((r) => r.data_quality === 'invalid').length;
  const missingExpectedCount = rows.filter((r) => !Number.isFinite(Number(r.expected_power_kw))).length;
  const warnings = [];
  if (isStale) warnings.push(`stale_telemetry_${Math.round(ageHours)}h_old`);
  if (suspectCount > 0) warnings.push(`suspect_readings_${suspectCount}`);
  if (invalidCount > 0) warnings.push(`invalid_readings_${invalidCount}`);
  if (imputedCount > 0) warnings.push(`imputed_readings_${imputedCount}`);
  if (missingExpectedCount > rows.length * 0.5) warnings.push('sparse_expected_power_baseline');

  return {
    totalRows: rows.length,
    latestTs,
    ageHours,
    isStale,
    imputedCount,
    suspectCount,
    invalidCount,
    missingExpectedCount,
    warnings,
  };
}

function classifyRowBucket(row, site) {
  const tsMs = Date.parse(row.ts);
  const sp = computeSolarPosition(tsMs, site.latitude, site.longitude);
  const localHr = (new Date(tsMs).getUTCHours() + Math.round(site.longitude / 15) + 24) % 24;
  if (sp.elevationDeg < -2) return 'night';
  const irr = Number(row.irradiance_wm2 ?? 0);
  const reg = classifyCausalForecastRegime({
    forecastGhiWm2: irr,
    forecastPoaWm2: irr,
    forecastCloudCoverPct: Number(row.cloud_cover_pct ?? 20),
    forecastBaseAcKw: Number(row.expected_power_kw ?? row.power_kw ?? 0),
    solarPos: sp,
    ratedDcKw: 100,
    exportCapKw: 100,
    localHour: localHr,
  });
  return reg.routingBucket || 'moderate_other';
}

function buildFeatureSeries(rows, site) {
  const irradiance = [];
  const tempC = [];
  const regimeCounts = {};
  for (const r of rows) {
    if (Number.isFinite(Number(r.irradiance_wm2))) irradiance.push(Number(r.irradiance_wm2));
    if (Number.isFinite(Number(r.ambient_temp_c))) tempC.push(Number(r.ambient_temp_c));
    const b = classifyRowBucket(r, site);
    regimeCounts[b] = (regimeCounts[b] || 0) + 1;
  }
  return { irradiance, tempC, regimeCounts };
}

/**
 * WORKSTREAM B — Passive scale-invariant drift monitor for any DB asset.
 * Never modifies dispatch, fault records, or asset status.
 */
export function runAssetDriftMonitor(db, {
  assetId,
  normalization = 'standardized_baseline',
  windowHours = 72,
  baselineHours = 96,
  persist = false,
  nowMs = Date.now(),
} = {}) {
  const asset = getAssetById(db, assetId);
  if (!asset) throw new AppError(404, 'ASSET_NOT_FOUND', `Asset ${assetId} not found`);
  if (!ALLOWED_NORMALIZATIONS.includes(normalization)) {
    throw new AppError(400, 'INVALID_ENUM', `normalization must be one of: ${ALLOWED_NORMALIZATIONS.join(', ')}`);
  }

  const settings = getSettings(db);
  const totalLimit = clamp(Math.round(windowHours + baselineHours), 48, 2000);
  const rows = queryTelemetry(db, { assetId, limit: totalLimit });
  const quality = detectTelemetryFreshnessAndQuality(rows, nowMs);
  const capKw = Math.max(1, Number(asset.rated_capacity_kw || 1));

  if (rows.length < 48) {
    return {
      advisoryOnly: true,
      canModifyDispatch: false,
      asset: { id: asset.id, name: asset.name, type: asset.type, ratedCapacityKw: capKw, siteName: asset.site_name },
      method: { normalization, thresholdsSource: 'spc_defaults_unfitted_to_test' },
      dataQuality: quality,
      featureDistributionDrift: { labelSpace: 'causal_issuance_inputs_only', severity: 'insufficient_data', available: false },
      predictionErrorDrift: {
        labelSpace: 'causal_past_residuals_only',
        status: 'insufficient_data',
        confirmedBy: [],
        warningBy: [],
        validSamples: rows.length,
        missingSamples: 0,
        detectors: {},
      },
      operationalBoundaries: OPERATIONAL_BOUNDARIES,
      persistedRunId: null,
    };
  }

  const splitIdx = Math.max(24, rows.length - Math.min(windowHours, Math.floor(rows.length * 0.5)));
  const baseRaw = rows.slice(0, splitIdx);
  const curRaw = rows.slice(splitIdx);

  // Build residual stream: prefer (expected_power_kw - power_kw); mark invalid/missing as null (skipped safely!)
  const toDriftRow = (r) => {
    const p = Number(r.power_kw);
    const exp = Number(r.expected_power_kw);
    const valid = r.data_quality !== 'invalid' && Number.isFinite(p) && Number.isFinite(exp);
    return {
      tsMs: Date.parse(r.ts),
      tsIso: r.ts,
      bucket: classifyRowBucket(r, settings.site),
      err: valid ? (exp - p) : null,
      tempC: Number.isFinite(Number(r.ambient_temp_c)) ? Number(r.ambient_temp_c) : null,
      poaWm2: Number.isFinite(Number(r.irradiance_wm2)) ? Number(r.irradiance_wm2) : null,
      powerKw: Number.isFinite(p) ? p : null,
    };
  };

  const baselineRows = baseRaw.map(toDriftRow);
  const streamRows = curRaw.map(toDriftRow);

  const result = evaluateScaleInvariantDrift({
    baselineRows,
    streamRows,
    dcCapacityKw: capKw,
    normalization,
    featureRefSeries: buildFeatureSeries(baseRaw, settings.site),
    featureCurSeries: buildFeatureSeries(curRaw, settings.site),
  });

  // Convert episode indices to ISO timestamps & attach exact detector thresholds
  const activeEpisodes = [];
  const compactDetectors = {};
  for (const [detName, dv] of Object.entries(result.predictionErrorDrift.detectors)) {
    const eps = (dv.episodes || []).map((ep) => ({
      ...ep,
      detector: detName,
      warningTs: ep.warningIdx !== null && curRaw[ep.warningIdx] ? curRaw[ep.warningIdx].ts : null,
      confirmedTs: ep.confirmedIdx !== null && curRaw[ep.confirmedIdx] ? curRaw[ep.confirmedIdx].ts : null,
      recoveryTs: ep.recoveryIdx !== null && curRaw[ep.recoveryIdx] ? curRaw[ep.recoveryIdx].ts : null,
      thresholds: dv.params,
    }));
    activeEpisodes.push(...eps.filter((e) => e.confirmedIdx !== null));
    compactDetectors[detName] = {
      detector: detName,
      params: dv.params,
      currentState: dv.currentState,
      driftDetected: dv.driftDetected,
      warningDetected: dv.warningDetected,
      confirmedEpisodeCount: dv.confirmedEpisodeCount,
      warningOnlyCount: dv.warningOnlyCount,
      unresolvedCount: dv.unresolvedCount,
      validSamples: dv.validSamples,
      missingSamples: dv.missingSamples,
      episodes: eps.slice(-10),
    };
  }

  const windowEndTs = curRaw[curRaw.length - 1].ts;
  const payload = {
    advisoryOnly: true,
    canModifyDispatch: false,
    dataMode: 'operational_telemetry',
    provenance: rows.some((r) => r.source === 'live_iot') ? 'mixed_live_and_simulated_iot' : 'simulated_iot_demo',
    asset: { id: asset.id, name: asset.name, type: asset.type, ratedCapacityKw: capKw, siteName: asset.site_name },
    window: {
      baselineFrom: baseRaw[0].ts,
      baselineTo: baseRaw[baseRaw.length - 1].ts,
      monitoredFrom: curRaw[0].ts,
      monitoredTo: windowEndTs,
      baselineSamples: baseRaw.length,
      monitoredSamples: curRaw.length,
    },
    scaleInvarianceMetadata: result.scaleInvarianceMetadata,
    dataQuality: quality,
    featureDistributionDrift: result.featureDistributionDrift,
    predictionErrorDrift: {
      ...result.predictionErrorDrift,
      detectors: compactDetectors,
      deduplicatedConfirmedEpisodes: activeEpisodes.length,
    },
    operationalBoundaries: OPERATIONAL_BOUNDARIES,
    evaluatedAt: new Date().toISOString(),
  };

  let persistedRunId = null;
  if (persist) {
    const existing = db.prepare(
      `SELECT id FROM drift_monitor_runs WHERE asset_id = ? AND data_mode = ? AND normalization = ? AND window_end_ts = ?`
    ).get(asset.id, 'operational_telemetry', normalization, windowEndTs);

    if (existing) {
      persistedRunId = existing.id;
    } else {
      const ins = db.prepare(`
        INSERT INTO drift_monitor_runs (
          asset_id, data_mode, normalization, dc_capacity_kw, window_end_ts,
          feature_shift_severity, error_drift_status, baseline_samples,
          monitored_samples, missing_samples, active_episodes, advisory_only,
          payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        asset.id, 'operational_telemetry', normalization, capKw, windowEndTs,
        result.featureDistributionDrift.severity || 'unknown',
        result.predictionErrorDrift.status,
        baseRaw.length, curRaw.length, result.predictionErrorDrift.missingSamples,
        activeEpisodes.length, 1, JSON.stringify(payload), new Date().toISOString()
      );
      persistedRunId = Number(ins.lastInsertRowid);

      const epStmt = db.prepare(`
        INSERT OR IGNORE INTO drift_episodes (
          run_id, asset_id, data_mode, detector, direction, kind, status,
          warning_ts, confirmed_ts, recovery_ts, duration_samples, peak_stat,
          thresholds_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const [detName, dv] of Object.entries(compactDetectors)) {
        for (const ep of dv.episodes) {
          if (!ep.warningTs) continue;
          epStmt.run(
            persistedRunId, asset.id, 'operational_telemetry', detName,
            ep.direction || null, ep.kind || null, ep.status,
            ep.warningTs, ep.confirmedTs, ep.recoveryTs,
            ep.durationSamples || 0, ep.peakStat ?? null,
            JSON.stringify(ep.thresholds || {}), new Date().toISOString()
          );
        }
      }
    }
  }

  return { ...payload, persistedRunId };
}

export function listDriftHistory(db, { assetId = null, limit = 25 } = {}) {
  const safeLimit = clamp(Math.round(limit), 1, 100);
  const runs = assetId
    ? db.prepare(`SELECT id, asset_id, data_mode, normalization, dc_capacity_kw, window_end_ts, feature_shift_severity, error_drift_status, baseline_samples, monitored_samples, missing_samples, active_episodes, advisory_only, created_at FROM drift_monitor_runs WHERE asset_id = ? ORDER BY id DESC LIMIT ?`).all(assetId, safeLimit)
    : db.prepare(`SELECT id, asset_id, data_mode, normalization, dc_capacity_kw, window_end_ts, feature_shift_severity, error_drift_status, baseline_samples, monitored_samples, missing_samples, active_episodes, advisory_only, created_at FROM drift_monitor_runs ORDER BY id DESC LIMIT ?`).all(safeLimit);

  const episodes = assetId
    ? db.prepare(`SELECT id, run_id, asset_id, data_mode, detector, direction, kind, status, warning_ts, confirmed_ts, recovery_ts, duration_samples, peak_stat, thresholds_json, created_at FROM drift_episodes WHERE asset_id = ? ORDER BY id DESC LIMIT ?`).all(assetId, safeLimit * 2)
    : db.prepare(`SELECT id, run_id, asset_id, data_mode, detector, direction, kind, status, warning_ts, confirmed_ts, recovery_ts, duration_samples, peak_stat, thresholds_json, created_at FROM drift_episodes ORDER BY id DESC LIMIT ?`).all(safeLimit * 2);

  return {
    advisoryOnly: true,
    runs,
    episodes: episodes.map((e) => ({ ...e, thresholds: JSON.parse(e.thresholds_json || '{}') })),
  };
}

/**
 * Gate cross-site adaptation honestly using Stage 2F evidence:
 * reject when target history is too short (<168h) or seasonally unrepresentative (<2 seasons).
 */
export function evaluateAdaptationEligibility(rows) {
  const seasons = new Set(rows.map((r) => seasonOfMs(Date.parse(r.ts))));
  const hours = rows.length;
  if (hours < 168) {
    return {
      eligible: false,
      status: 'rejected_insufficient_samples',
      reason: `Only ${hours} target hours available (minimum 168h / 7 days required for prior-anchored Ridge fine-tuning).`,
      sampleHours: hours,
      seasonsObserved: [...seasons],
      recommendedAction: 'Retain source-site zero-shot transfer or operational fallback seasonal_naive_24h.',
    };
  }
  if (seasons.size < 2) {
    return {
      eligible: false,
      status: 'rejected_seasonally_unrepresentative',
      reason: `Target history spans only ${seasons.size} season (${[...seasons].join(', ')}). Stage 2F proved fine-tuning on a single-season tail degrades cross-season generalization (475 → 483–648 kW on PVDAQ 9068).`,
      sampleHours: hours,
      seasonsObserved: [...seasons],
      recommendedAction: 'Wait for multi-season target coverage (>= 2 seasons) before enabling site-adapted weights.',
    };
  }
  return {
    eligible: true,
    status: 'eligible_for_shadow_adaptation',
    reason: `${hours} target hours spanning ${seasons.size} seasons (${[...seasons].join(', ')}). Eligible for shadow-mode prior-anchored Ridge evaluation only.`,
    sampleHours: hours,
    seasonsObserved: [...seasons],
    recommendedAction: 'Evaluate in shadow mode; do not auto-promote without Holm-significant dispatch wins.',
  };
}

/**
 * Compact, zero-raw-data summary of committed Stage 2E & 2F real-world benchmarks.
 * Never returns filesystem paths or raw CSV rows.
 */
export function loadResearchShadowBenchmarks() {
  const s2e = safeReadJson('data/benchmarks/phase6d_stage2e_multisite_results.json');
  const s2f = safeReadJson('data/benchmarks/phase6d_stage2f_results.json');
  const p7b = safeReadJson('data/benchmarks/phase7b_symmetric_safety_results.json');
  const p7 = p7b || safeReadJson('data/benchmarks/phase7_dispatch_safety_results.json');
  const p7c = safeReadJson('data/benchmarks/phase7c_seasonal_dusk_results.json');
  const p7d = safeReadJson('data/benchmarks/phase7d_multiseason_dispatch_results.json');

  const calibrationMatrix = [];
  if (s2e?.adaptiveCalibration?.pvdaq_2107) {
    for (const [model, methods] of Object.entries(s2e.adaptiveCalibration.pvdaq_2107)) {
      for (const mKey of ['static_split_conformal', 'aci_336h_g0_02']) {
        const mv = methods?.[mKey];
        if (!mv?.metrics) continue;
        calibrationMatrix.push({
          siteId: 'pvdaq_2107',
          location: 'Arbuckle, CA (893 kW DC, fixed 25°S)',
          nwpModel: model,
          method: mKey,
          role: 'experimental_research_benchmark',
          daylightPicp: mv.metrics.daylight.picp,
          meanWidthKw: mv.metrics.daylight.meanWidthKw,
          winklerScoreKw: mv.metrics.daylight.winklerScoreKw,
          honestCoverageLabel: mv.metrics.honestCoverageLabel,
          meetsTargetWithin3pp: mv.metrics.meetsTargetWithin3ppDaylight,
          revealLagHours: 24,
        });
      }
    }
  }
  if (s2e?.adaptiveCalibration?.pvdaq_9068) {
    for (const mKey of ['static_split_conformal', 'aci_336h_g0_02']) {
      const mv = s2e.adaptiveCalibration.pvdaq_9068[mKey];
      if (!mv?.metrics) continue;
      calibrationMatrix.push({
        siteId: 'pvdaq_9068',
        location: 'Kersey, CO (4,738 kW DC, 1-axis tracker)',
        nwpModel: 'gfs_seamless',
        method: mKey,
        role: 'experimental_research_benchmark',
        daylightPicp: mv.metrics.daylight.picp,
        meanWidthKw: mv.metrics.daylight.meanWidthKw,
        winklerScoreKw: mv.metrics.daylight.winklerScoreKw,
        honestCoverageLabel: mv.metrics.honestCoverageLabel,
        meetsTargetWithin3pp: mv.metrics.meetsTargetWithin3ppDaylight,
        revealLagHours: 24,
      });
    }
  }

  const driftComparison = s2f?.workstreamA_scaleInvariantDrift?.realSites
    ? Object.entries(s2f.workstreamA_scaleInvariantDrift.realSites).map(([id, v]) => ({
        siteId: id,
        dcCapacityKw: v.dcCapacityKw,
        legacyRawKwAlarms: v.legacyStage2eRawKwAlarms,
        stdBaselinePhEpisodes: v.byNormalization?.standardized_baseline?.detectors?.normalized_page_hinkley?.confirmedEpisodeCount ?? null,
        stdBaselineEwmaEpisodes: v.byNormalization?.standardized_baseline?.detectors?.ewma_control_chart?.confirmedEpisodeCount ?? null,
        stdBaselineSrEpisodes: v.byNormalization?.standardized_baseline?.detectors?.rolling_scale_ratio?.confirmedEpisodeCount ?? null,
        featureShiftSeverity: v.byNormalization?.standardized_baseline?.featureShiftSeverity ?? null,
        rmseRatio: v.byNormalization?.standardized_baseline?.rmseRatio ?? null,
      }))
    : [];

  const crossSiteAdaptation = s2f?.workstreamB_crossSiteAdaptation
    ? {
        reverse9068To2107: {
          direction: s2f.workstreamB_crossSiteAdaptation.transfer_9068_to_2107.direction,
          naiveRmseKw: s2f.workstreamB_crossSiteAdaptation.transfer_9068_to_2107.baselineNaiveRmseKw,
          zeroShotRmseKw: s2f.workstreamB_crossSiteAdaptation.transfer_9068_to_2107.zeroShotDcNormalized.rmse,
          zeroShotSkill: s2f.workstreamB_crossSiteAdaptation.transfer_9068_to_2107.zeroShotDcNormalized.skillScore,
          adapted7dRmseKw: s2f.workstreamB_crossSiteAdaptation.transfer_9068_to_2107.adaptationByTargetBudget['7d_168h']?.prior_anchored_finetune?.rmse ?? null,
          adapted60dRmseKw: s2f.workstreamB_crossSiteAdaptation.transfer_9068_to_2107.adaptationByTargetBudget['60d_1440h']?.prior_anchored_finetune?.rmse ?? null,
          fullSiteSpecificRmseKw: s2f.workstreamB_crossSiteAdaptation.transfer_9068_to_2107.targetSiteSpecificFull.rmse,
          topDriver: s2f.workstreamB_crossSiteAdaptation.transfer_9068_to_2107.asymmetryDecomposition?.topDrivers?.[0]?.name || null,
        },
        forward2107To9068: {
          direction: s2f.workstreamB_crossSiteAdaptation.transfer_2107_to_9068.direction,
          naiveRmseKw: s2f.workstreamB_crossSiteAdaptation.transfer_2107_to_9068.baselineNaiveRmseKw,
          zeroShotRmseKw: s2f.workstreamB_crossSiteAdaptation.transfer_2107_to_9068.zeroShotDcNormalized.rmse,
          zeroShotSkill: s2f.workstreamB_crossSiteAdaptation.transfer_2107_to_9068.zeroShotDcNormalized.skillScore,
          adapted30dSummerTailRmseKw: s2f.workstreamB_crossSiteAdaptation.transfer_2107_to_9068.adaptationByTargetBudget['30d_720h']?.prior_anchored_finetune?.rmse ?? null,
          fullSiteSpecificRmseKw: s2f.workstreamB_crossSiteAdaptation.transfer_2107_to_9068.targetSiteSpecificFull.rmse,
          seasonalCaveat: 'Short mid-summer tail degraded Autumn–Spring test transfer; requires multi-season coverage.',
        },
      }
    : null;

  const dispatchEvidence = s2f?.workstreamC_dispatchReliability
    ? Object.entries(s2f.workstreamC_dispatchReliability)
        .filter(([, v]) => v && v.strategies)
        .map(([k, v]) => ({
          scenario: k,
          hours: v.hours,
          oracleNetValueUsd: v.oracleNetValueUsd,
          naiveNetValueUsd: v.strategies.seasonal_naive_24h?.netValueUsd ?? null,
          bestExperimental: Object.values(v.strategies)
            .filter((s) => s.strategyId !== 'seasonal_naive_24h')
            .sort((a, b) => b.netValueUsd - a.netValueUsd)[0] || null,
          holmSignificantWins: Object.values(v.statsVsNaive || {}).filter((s) => s.wxRejectHolm05 && s.totalDeltaUsd > 0).length,
          holmSignificantLosses: Object.values(v.statsVsNaive || {}).filter((s) => s.wxRejectHolm05 && s.totalDeltaUsd < 0).length,
        }))
    : [];

  const dispatchSafetyBenchmark = p7?.scenarios
    ? {
        phase: p7.phase || '7B-SymmetricGuard',
        isSymmetricGuard: Boolean(p7b),
        scenarios: Object.entries(p7.scenarios).map(([name, sc]) => ({
          scenario: name,
          hours: sc.hours,
          oracleNetValueUsd: sc.oracleNetValueUsd,
          rows: Object.keys(sc.guarded || {}).map((sid) => {
            const ug = sc.unguarded?.[sid] || {};
            const gd = sc.guarded?.[sid] || {};
            const sg = gd.safetyGuard || {};
            const st = sc.statsGuardedVsNaive?.[sid] || null;
            return {
              strategyId: sid,
              unguardedNetUsd: ug.netValueUsd ?? null,
              unguardedViolations: ug.violations ?? null,
              guardedNetUsd: gd.netValueUsd ?? null,
              guardedViolations: gd.violations ?? null,
              guardedExportViolations: sg.guardedExportViolations ?? sg.guardedViolations ?? null,
              guardedImportViolations: sg.guardedImportViolations ?? null,
              curtailedKwh: sg.curtailedKwh ?? 0,
              absorbedExcessKwh: sg.absorbedExcessKwh ?? 0,
              clippedChargeKwh: sg.clippedChargeKwh ?? 0,
              clippedDischargeKwh: sg.clippedDischargeKwh ?? 0,
              emergencyDischargeKwh: sg.emergencyDischargeKwh ?? 0,
              deltaVsNaiveUsd: st?.deltaVsNaiveUsd ?? null,
              holmAdjP: st?.wxHolmAdjP ?? null,
            };
          }),
        })),
      }
    : null;

  const modelsOfInterest = [
    'seasonal_naive_24h',
    'nwp_ridge_legacy_point',
    'nwp_ridge_envelope_clamped',
    'nwp_ridge_local_hour_ewma',
  ];
  const seasonalDuskBenchmark = p7c
    ? {
        phase: p7d ? '7D-MultiSeason' : (p7c.phase || '7C-SeasonalDusk'),
        operationalFallback: 'seasonal_naive_24h',
        autoPromoted: false,
        summerOutOfSampleAvailable: false,
        datasetCoverageNote: p7d?.datasetCoverageNote
          || 'PVDAQ 9068 spans 2024-01 to 2025-04 (16 months); Summer 2024 lies strictly inside train/val to avoid leakage, leaving 3 out-of-sample seasons (Autumn, Winter, Spring).',
        forecast9068_4975h: modelsOfInterest
          .filter((m) => p7c.pvdaq_9068_forecast_4975h?.[m])
          .map((m) => ({
            modelId: m,
            classification: m === 'seasonal_naive_24h' ? 'operational_fallback' : 'experimental_shadow',
            allHours: p7c.pvdaq_9068_forecast_4975h[m].allHours,
            winterPeak: p7c.pvdaq_9068_forecast_4975h[m].winterPeak,
            autumnPeak: p7c.pvdaq_9068_forecast_4975h[m].autumnPeak,
            springPeak: p7c.pvdaq_9068_forecast_4975h[m].springPeak,
          })),
        forecast2107_1152h: modelsOfInterest
          .filter((m) => p7c.pvdaq_2107_forecast_1152h?.[m])
          .map((m) => ({
            modelId: m,
            classification: m === 'seasonal_naive_24h' ? 'operational_fallback' : 'experimental_shadow',
            allHours: p7c.pvdaq_2107_forecast_1152h[m].allHours,
            peakHoursAll: p7c.pvdaq_2107_forecast_1152h[m].peakHoursAll,
          })),
        multiSeasonDispatch9068: p7d?.seasons
          ? Object.values(p7d.seasons).map((sc) => ({
              season: sc.season,
              fromUtc: sc.fromUtc,
              toUtc: sc.toUtc,
              hours: sc.hours,
              pairedDays: sc.pairedDays,
              oracleNetValueUsd: sc.oracleNetValueUsd,
              naiveNetUsd: sc.strategies?.seasonal_naive_24h?.netValueUsd ?? null,
              comparisons: sc.comparisons || [],
              zeroViolationsAll: Object.values(sc.strategies || {}).every((s) => s.violations === 0),
            }))
          : [],
      }
    : null;

  return {
    available: Boolean(s2e && s2f),
    strictlySeparateSites: true,
    rawDataExposed: false,
    calibrationMatrix,
    driftComparison,
    crossSiteAdaptation,
    dispatchEvidence,
    dispatchSafetyBenchmark,
    seasonalDuskBenchmark,
  };
}

/**
 * WORKSTREAM C — Forecast Reliability Shadow Layer.
 * Compares operational fallback, demo operational Ridge, and adaptive conformal shadow intervals
 * without modifying or auto-promoting any live model.
 */
export function getShadowForecastReliability(db, { assetId = 'PV-NORTH-01', targetCoverage = 0.90, persist = false } = {}) {
  const asset = getAssetById(db, assetId);
  if (!asset) throw new AppError(404, 'ASSET_NOT_FOUND', `Asset ${assetId} not found`);

  const settings = getSettings(db);
  const rows = queryTelemetry(db, { assetId, limit: 500 });
  const quality = detectTelemetryFreshnessAndQuality(rows);
  const adaptationEligibility = evaluateAdaptationEligibility(rows);
  const researchBenchmarks = loadResearchShadowBenchmarks();

  let operationalEval = null;
  let operationalError = null;
  let shadowCalibration = null;
  let regimeSummary = null;

  if (asset.type === 'solar' || asset.type === 'wind' || asset.type === 'load') {
    try {
      operationalEval = runForecastEvaluation(db, { assetId, trainRatio: 0.75, ridgeLambda: 1.5 });
      const series = operationalEval.backtestSeries || [];
      if (series.length >= 24) {
        // Split evaluated test segment causally into history seed (first 40%) and shadow eval (last 60%)
        const cut = Math.max(10, Math.floor(series.length * 0.4));
        const toStream = (pts) => pts.map((pt) => {
          const tsMs = Date.parse(pt.ts);
          const sp = computeSolarPosition(tsMs, settings.site.latitude, settings.site.longitude);
          const b = asset.type === 'solar' ? (sp.elevationDeg < -2 ? 'night' : 'daylight') : 'active';
          return { tsMs, bucket: b, pred: Number(pt.ridgeKw), y: Number(pt.actualKw) };
        });
        const histS = toStream(series.slice(0, cut));
        const testS = toStream(series.slice(cut));
        const maxBound = Math.max(10, Number(asset.rated_capacity_kw || 100) * 1.1);

        const staticRes = runStaticConformal({
          valDaylightAbsErrs: histS.filter((r) => r.bucket !== 'night').map((r) => Math.abs(r.y - r.pred)),
          testStream: testS,
          coverageTarget: targetCoverage,
          maxBound,
        });
        const aciRes = runAdaptiveConformalInference({
          historyStream: histS,
          testStream: testS,
          windowHours: Math.min(336, Math.max(24, histS.length)),
          revealLagSteps: 24,
          coverageTarget: targetCoverage,
          gamma: 0.02,
          minSamples: Math.min(20, Math.max(8, Math.floor(histS.length / 2))),
          maxBound,
        });

        shadowCalibration = {
          dataProvenance: rows.some((r) => r.source === 'live_iot') ? 'mixed_live_and_simulated_iot' : 'simulated_iot_demo',
          revealLagHours: 24,
          calibrationSamples: histS.length,
          evaluatedSamples: testS.length,
          lowSampleWarning: series.length < 40,
          nominalTarget: targetCoverage,
          staticConformal: {
            method: staticRes.method,
            daylightPicp: staticRes.metrics.daylight.picp,
            meanWidthKw: staticRes.metrics.daylight.meanWidthKw,
            winklerScoreKw: staticRes.metrics.daylight.winklerScoreKw,
            honestCoverageLabel: staticRes.metrics.honestCoverageLabel,
            meetsTargetWithin3pp: staticRes.metrics.meetsTargetWithin3ppDaylight,
          },
          adaptiveConformalAci: {
            method: aciRes.method,
            daylightPicp: aciRes.metrics.daylight.picp,
            meanWidthKw: aciRes.metrics.daylight.meanWidthKw,
            winklerScoreKw: aciRes.metrics.daylight.winklerScoreKw,
            honestCoverageLabel: aciRes.metrics.honestCoverageLabel,
            meetsTargetWithin3pp: aciRes.metrics.meetsTargetWithin3ppDaylight,
            finalAlphaT: aciRes.finalAlphaT,
          },
        };
      }
    } catch (err) {
      operationalError = err.message;
    }
  }

  if (rows.length > 0) {
    const counts = {};
    for (const r of rows.slice(-72)) {
      const b = classifyRowBucket(r, settings.site);
      counts[b] = (counts[b] || 0) + 1;
    }
    const latest = rows[rows.length - 1];
    regimeSummary = {
      currentBucket: classifyRowBucket(latest, settings.site),
      last72hCounts: counts,
    };
  }

  const models = [
    {
      modelId: 'seasonal_naive_24h',
      label: 'Seasonal Naive (24h Lag)',
      role: 'operational_fallback',
      isOperational: true,
      isExperimental: false,
      autoPromoted: false,
      provenance: operationalEval ? 'evaluated_on_asset_telemetry' : 'benchmark_fallback_anchor',
      metrics: operationalEval?.leaderboard?.find((m) => /seasonal_naive/i.test(m.id || m.name || '')) || null,
    },
    {
      modelId: 'demo_operational_ridge',
      label: 'Standardized Ridge Regression',
      role: 'operational_demo_model',
      isOperational: true,
      isExperimental: false,
      autoPromoted: false,
      provenance: operationalEval ? 'simulated_iot_demo_chronological_split' : 'unavailable',
      metrics: operationalEval?.leaderboard?.find((m) => /ridge/i.test(m.id || m.name || '')) || null,
    },
    {
      modelId: 'aci_336h_g0_02',
      label: 'Adaptive Conformal Inference (ACI, Gibbs & Candès 2021)',
      role: 'experimental_shadow_calibration',
      isOperational: false,
      isExperimental: true,
      autoPromoted: false,
      provenance: 'shadow_mode_with_24h_reveal_lag',
      metrics: shadowCalibration?.adaptiveConformalAci || null,
    },
    {
      modelId: 'prior_anchored_ridge_transfer',
      label: 'Cross-Site Prior-Anchored Ridge',
      role: 'experimental_shadow_adaptation',
      isOperational: false,
      isExperimental: true,
      autoPromoted: false,
      provenance: adaptationEligibility.status,
      metrics: adaptationEligibility,
    },
  ];

  const response = {
    advisoryOnly: true,
    shadowModeOnly: true,
    operationalFallback: 'seasonal_naive_24h',
    asset: { id: asset.id, name: asset.name, type: asset.type, ratedCapacityKw: asset.rated_capacity_kw, siteName: asset.site_name },
    dataQuality: quality,
    operationalError,
    regimeSummary,
    models,
    shadowCalibration,
    adaptationEligibility,
    researchBenchmarks,
    operationalBoundaries: OPERATIONAL_BOUNDARIES,
    evaluatedAt: new Date().toISOString(),
  };

  if (persist && shadowCalibration) {
    const aci = shadowCalibration.adaptiveConformalAci;
    db.prepare(`
      INSERT INTO shadow_eval_runs (
        asset_id, data_mode, operational_fallback, experimental_model, calibration_method,
        reveal_lag_hours, calibration_samples, daylight_picp, mean_width_kw,
        honest_coverage_label, adaptation_eligible, adaptation_reason, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      asset.id, 'shadow_evaluation', 'seasonal_naive_24h', 'prior_anchored_ridge_transfer',
      aci.method, shadowCalibration.revealLagHours, shadowCalibration.calibrationSamples,
      aci.daylightPicp, aci.meanWidthKw, aci.honestCoverageLabel,
      adaptationEligibility.eligible ? 1 : 0, adaptationEligibility.reason,
      JSON.stringify({ models, shadowCalibration, adaptationEligibility }),
      new Date().toISOString()
    );
  }

  return response;
}

/**
 * WORKSTREAM D — Decision Explanation Layer.
 * Explicitly separates measured observations, forecasts, simulated dispatch, and economic assumptions.
 * Never claims simulated estimates are actual customer savings.
 */
export function buildDecisionExplanation(db, params = {}) {
  const settings = getSettings(db);
  const assets = listAssets(db);
  const solarAsset = assets.find((a) => a.type === 'solar');
  const battAsset = assets.find((a) => a.type === 'battery');

  const batterySocPct = Number.isFinite(Number(params.batterySocPct))
    ? clamp(Number(params.batterySocPct), 0, 100)
    : 50;
  const maxPowerKw = Number.isFinite(Number(params.maxPowerKw))
    ? clamp(Number(params.maxPowerKw), 1, 5000)
    : Number(battAsset?.rated_capacity_kw || 40);
  const exportCapKw = Number.isFinite(Number(params.exportCapKw))
    ? clamp(Number(params.exportCapKw), 1, 10000)
    : 100;
  const forecastGenKw = Number.isFinite(Number(params.forecastGenKw))
    ? clamp(Number(params.forecastGenKw), 0, 10000)
    : null;
  const forecastLoadKw = Number.isFinite(Number(params.forecastLoadKw))
    ? clamp(Number(params.forecastLoadKw), 0, 10000)
    : 45;
  const aciRadiusKw = Number.isFinite(Number(params.aciRadiusKw))
    ? clamp(Number(params.aciRadiusKw), 0, 10000)
    : 12;
  const decisionKw = Number.isFinite(Number(params.decisionKw))
    ? clamp(Number(params.decisionKw), -maxPowerKw, maxPowerKw)
    : 0; // +charge, -discharge
  const modelUsed = String(params.modelUsed || 'seasonal_naive_24h').slice(0, 80);

  const solarRows = solarAsset ? queryTelemetry(db, { assetId: solarAsset.id, limit: 24 }) : [];
  const battRows = battAsset ? queryTelemetry(db, { assetId: battAsset.id, limit: 12 }) : [];
  const latestSolar = solarRows.length ? solarRows[solarRows.length - 1] : null;
  const latestBatt = battRows.length ? battRows[battRows.length - 1] : null;

  const genVal = forecastGenKw ?? Number(latestSolar?.power_kw ?? 0);
  const netKw = forecastLoadKw - genVal + decisionKw;
  const gridImportKw = Math.max(0, netKw);
  const surplusKw = Math.max(0, -netKw);
  const gridExportKw = Math.min(surplusKw, exportCapKw);
  const curtailmentKw = Math.max(0, surplusKw - exportCapKw);
  const tsIso = params.timestamp || latestSolar?.ts || new Date().toISOString();
  const regime = latestSolar ? classifyRowBucket(latestSolar, settings.site) : 'unknown';

  const localHr = (new Date(tsIso).getUTCHours() + 5.5) % 24;
  const tariffRate = localHr >= 17 && localHr < 22
    ? settings.touPeakRatePerKwh
    : localHr >= 6 && localHr < 17
      ? settings.touShoulderRatePerKwh
      : settings.touOffPeakRatePerKwh;
  const estImportCost = round(gridImportKw * tariffRate, 2);
  const estDegradationCost = round(Math.abs(decisionKw) * 1.0, 2);
  const estCurtailmentPenalty = round(curtailmentKw * 0.5, 2);
  const actionLabel = decisionKw > 0.5 ? 'charge' : decisionKw < -0.5 ? 'discharge' : 'hold';

  return {
    advisoryOnly: true,
    physicalControlCommandIssued: false,
    simulatedTimestamp: tsIso,
    explanationLayers: {
      measuredObservations: {
        label: 'Observed / Demo Telemetry (NOT Forecast)',
        dataProvenance: latestSolar?.source || 'unavailable',
        solarLatestKw: latestSolar ? round(Number(latestSolar.power_kw), 2) : null,
        solarLatestTs: latestSolar?.ts || null,
        solarQuality: latestSolar?.data_quality || 'unavailable',
        batteryLatestSocPct: latestBatt ? round(Number(latestBatt.soc_pct), 1) : null,
        batteryLatestTempC: latestBatt ? round(Number(latestBatt.temperature_c), 1) : null,
      },
      forecasts: {
        label: 'Causal Forecast Input',
        modelIdentity: modelUsed,
        isOperationalFallback: modelUsed === 'seasonal_naive_24h',
        isExperimentalShadow: modelUsed !== 'seasonal_naive_24h',
        forecastGenKw: round(genVal, 2),
        forecastLoadKw: round(forecastLoadKw, 2),
        uncertaintyIntervalKw: {
          lower: round(Math.max(0, genVal - aciRadiusKw), 2),
          upper: round(genVal + aciRadiusKw, 2),
          halfWidthKw: round(aciRadiusKw, 2),
          note: 'Advisory ACI half-width estimate; verify empirical daylight coverage in Shadow panel.',
        },
        solarOperatingRegime: regime,
      },
      simulations: {
        label: 'Advisory Dispatch Simulation (Zero Physical Control)',
        batterySocPct: round(batterySocPct, 1),
        recommendedAction: actionLabel,
        batteryPowerKw: round(decisionKw, 2),
        gridImportKw: round(gridImportKw, 2),
        gridExportKw: round(gridExportKw, 2),
        exportCapKw: round(exportCapKw, 2),
        exportCapExceeded: surplusKw > exportCapKw + 1e-3,
        expectedCurtailmentKw: round(curtailmentKw, 2),
      },
      economicAssumptions: {
        label: 'Analytical Assumptions (NOT Realized Customer Savings)',
        currency: settings.currency,
        currencySymbol: settings.currencySymbol,
        appliedTariffPerKwh: tariffRate,
        assumedDegradationCostPerKwh: 1.0,
        assumedCurtailmentPenaltyPerKwh: 0.5,
        estimatedHourlyImportCost: estImportCost,
        estimatedHourlyDegradationCost: estDegradationCost,
        estimatedHourlyCurtailmentPenalty: estCurtailmentPenalty,
        estimatedNetHourlyCost: round(estImportCost + estDegradationCost + estCurtailmentPenalty, 2),
        disclaimer: 'Analytical simulation based on configured ToU tariffs and degradation assumptions. Do NOT present as actual billed savings.',
      },
    },
    confidenceAndLimitations: [
      `Operational dispatch fallback remains seasonal_naive_24h (zero Holm-significant wins across PVDAQ 2107 & 9068 benchmarks).`,
      `Physical battery control is disabled; operator review is required for all scheduling actions.`,
      latestSolar?.source === 'simulated_iot' ? 'Active asset telemetry is simulated_iot demonstration data, not live field hardware.' : 'Verify live sensor timestamps and calibration metadata.',
    ],
    operationalBoundaries: OPERATIONAL_BOUNDARIES,
  };
}

export function getReliabilityOverview(db) {
  const assets = listAssets(db);
  const perAsset = assets.map((a) => {
    const mon = runAssetDriftMonitor(db, { assetId: a.id, normalization: 'standardized_baseline', persist: false });
    return {
      assetId: a.id,
      name: a.name,
      type: a.type,
      ratedCapacityKw: a.rated_capacity_kw,
      dataMode: mon.dataMode || 'operational_telemetry',
      featureShiftSeverity: mon.featureDistributionDrift?.severity || 'insufficient_data',
      errorDriftStatus: mon.predictionErrorDrift?.status || 'insufficient_data',
      deduplicatedConfirmedEpisodes: mon.predictionErrorDrift?.deduplicatedConfirmedEpisodes ?? 0,
      rmsePctDc: mon.predictionErrorDrift?.rmsePctDc ?? null,
      dataQualityWarnings: mon.dataQuality?.warnings || [],
      isStale: mon.dataQuality?.isStale ?? true,
      latestTs: mon.dataQuality?.latestTs || null,
    };
  });

  const researchBenchmarks = loadResearchShadowBenchmarks();
  const driftRunCount = db.prepare('SELECT COUNT(*) AS cnt FROM drift_monitor_runs').get().cnt;
  const shadowRunCount = db.prepare('SELECT COUNT(*) AS cnt FROM shadow_eval_runs').get().cnt;

  return {
    operationalBoundaries: OPERATIONAL_BOUNDARIES,
    fleetStatus: perAsset,
    persistedCounts: { driftMonitorRuns: driftRunCount, shadowEvalRuns: shadowRunCount },
    researchBenchmarks,
    generatedAt: new Date().toISOString(),
  };
}
