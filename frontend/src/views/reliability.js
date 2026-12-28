import { api } from '../api.js';
import { renderBarChart } from '../charts.js';
import { escapeHtml, fmtNum, fmtTimeShort, showToast } from '../utils.js';

function statusBadge(status) {
  if (status === 'normal' || status === 'stable') return 'badge-ok';
  if (status === 'warning' || status === 'moderate_shift') return 'badge-warn';
  if (status === 'confirmed_drift' || status === 'major_shift') return 'badge-critical';
  return 'badge-neutral';
}

function coverageBadge(label) {
  if (!label) return 'badge-neutral';
  if (label.startsWith('CALIBRATED')) return 'badge-ok';
  if (label.startsWith('OVERCOVERED')) return 'badge-warn';
  return 'badge-critical';
}

export async function renderReliability(root) {
  let selectedAsset = 'PV-NORTH-01';
  let selectedNorm = 'standardized_baseline';
  let explainState = {
    modelUsed: 'seasonal_naive_24h',
    batterySocPct: 55,
    forecastLoadKw: 45,
    aciRadiusKw: 12,
    decisionKw: -15,
    exportCapKw: 100,
  };

  async function loadAndRender({ persist = false } = {}) {
    root.innerHTML = `<div class="loading-state">Loading advisory reliability &amp; shadow evaluation…</div>`;

    const [overview, drift, history, shadow, explanation, intel, batch2] = await Promise.all([
      api.reliabilityOverview(),
      api.reliabilityDrift({ assetId: selectedAsset, normalization: selectedNorm, persist }),
      api.reliabilityDriftHistory({ assetId: selectedAsset, limit: 12 }),
      api.reliabilityShadow({ assetId: selectedAsset, persist }),
      api.reliabilityExplain(explainState),
      api.intelligenceMaintenance(168).catch(() => null),
      api.intelligenceBatch2(168).catch(() => null),
    ]);

    const assets = overview.fleetStatus || [];
    if (!assets.some((a) => a.assetId === selectedAsset) && assets.length) {
      selectedAsset = assets[0].assetId;
    }

    const rb = overview.researchBenchmarks || {};
    const calRows = rb.calibrationMatrix || [];
    const driftComp = rb.driftComparison || [];
    const safetyBench = rb.dispatchSafetyBenchmark || null;
    const seasonalBench = rb.seasonalDuskBenchmark || null;
    const detEntries = Object.entries(drift.predictionErrorDrift?.detectors || {});

    const fleetCards = assets.map((a) => `
      <div class="kpi-card ${escapeHtml(a.type)}">
        <div class="kpi-label">${escapeHtml(a.assetId)} · ${escapeHtml(a.type)}</div>
        <div class="kpi-value" style="font-size:18px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <span class="badge ${statusBadge(a.errorDriftStatus)}">${escapeHtml(a.errorDriftStatus)}</span>
          ${a.isStale ? '<span class="badge badge-warn">stale</span>' : ''}
        </div>
        <div class="kpi-foot">
          ${fmtNum(a.ratedCapacityKw, 0)} kW · Feature: <strong>${escapeHtml(a.featureShiftSeverity)}</strong> · Episodes: ${a.deduplicatedConfirmedEpisodes}
          ${a.rmsePctDc !== null ? ` · RMSE: ${fmtNum(a.rmsePctDc, 2)}% DC` : ''}
        </div>
      </div>
    `).join('');

    const detTableRows = detEntries.map(([name, d]) => `
      <tr>
        <td class="mono">${escapeHtml(name)}</td>
        <td><span class="badge ${statusBadge(d.currentState)}">${escapeHtml(d.currentState)}</span></td>
        <td class="num">${d.confirmedEpisodeCount}</td>
        <td class="num">${d.warningOnlyCount}</td>
        <td class="num">${d.unresolvedCount}</td>
        <td class="num">${d.validSamples} / ${d.missingSamples} miss</td>
        <td class="mono" style="font-size:11px;">${escapeHtml(JSON.stringify(d.params))}</td>
      </tr>
    `).join('');

    const histRows = (history.episodes || []).slice(0, 8).map((ep) => `
      <tr>
        <td class="mono">${escapeHtml(ep.detector)}</td>
        <td><span class="badge ${statusBadge(ep.status)}">${escapeHtml(ep.status)}</span></td>
        <td>${escapeHtml(ep.direction || '—')}</td>
        <td>${escapeHtml(ep.kind || '—')}</td>
        <td>${ep.warning_ts ? escapeHtml(fmtTimeShort(ep.warning_ts)) : '—'}</td>
        <td>${ep.confirmed_ts ? escapeHtml(fmtTimeShort(ep.confirmed_ts)) : '—'}</td>
        <td>${ep.recovery_ts ? escapeHtml(fmtTimeShort(ep.recovery_ts)) : 'active'}</td>
        <td class="num">${fmtNum(ep.peak_stat, 2)}</td>
      </tr>
    `).join('');

    const shadowModelRows = (shadow.models || []).map((m) => `
      <tr>
        <td><strong>${escapeHtml(m.label)}</strong><br><span class="mono" style="font-size:11px;color:var(--text-muted);">${escapeHtml(m.modelId)}</span></td>
        <td>
          <span class="badge ${m.isExperimental ? 'badge-warn' : 'badge-ok'}">
            ${m.isExperimental ? 'Experimental (Shadow)' : (m.role === 'operational_fallback' ? 'Operational Fallback' : 'Operational (Demo)')}
          </span>
        </td>
        <td style="font-size:12px;">${escapeHtml(m.provenance)}</td>
        <td class="num">${m.autoPromoted ? 'Yes' : 'No'}</td>
      </tr>
    `).join('');

    const calTableRows = calRows.map((c) => `
      <tr>
        <td><strong>${escapeHtml(c.siteId)}</strong><br><span style="font-size:11px;color:var(--text-muted);">${escapeHtml(c.location)}</span></td>
        <td class="mono">${escapeHtml(c.nwpModel)}</td>
        <td class="mono">${escapeHtml(c.method)}</td>
        <td class="num">${c.daylightPicp !== null ? `${fmtNum(c.daylightPicp * 100, 1)}%` : '—'}</td>
        <td class="num">${fmtNum(c.meanWidthKw, 1)} kW</td>
        <td class="num">${fmtNum(c.winklerScoreKw, 1)} kW</td>
        <td><span class="badge ${coverageBadge(c.honestCoverageLabel)}">${escapeHtml(c.honestCoverageLabel)}</span></td>
      </tr>
    `).join('');

    const sc = shadow.shadowCalibration;
    const ae = shadow.adaptationEligibility;
    const ex = explanation.explanationLayers;

    root.innerHTML = `
      <div class="banner banner-info" role="status" style="margin-bottom:14px;">
        <span>
          <strong>Advisory / Shadow Mode Only:</strong>
          Operational battery dispatch fallback remains <span class="mono">${escapeHtml(overview.operationalBoundaries.operationalFallback)}</span>.
          Auto-promotion: <strong>Disabled</strong> · Physical battery control: <strong>Disabled</strong> ·
          Persisted runs: ${overview.persistedCounts.driftMonitorRuns} drift / ${overview.persistedCounts.shadowEvalRuns} shadow.
        </span>
      </div>

      <section class="card">
        <div class="card-header">
          <div>
            <h2>Fleet Reliability Status (Scale-Invariant Passive Monitor)</h2>
            <p class="card-desc">Dimensionless standardized SPC monitoring across all assets. Drift alerts never alter dispatch or battery control.</p>
          </div>
          <div class="inline-controls">
            <label for="rel-asset" class="sr-only">Asset</label>
            <select id="rel-asset" aria-label="Select asset for reliability monitoring">
              ${assets.map((a) => `<option value="${escapeHtml(a.assetId)}" ${a.assetId === selectedAsset ? 'selected' : ''}>${escapeHtml(a.assetId)} (${escapeHtml(a.type)}, ${fmtNum(a.ratedCapacityKw, 0)} kW)</option>`).join('')}
            </select>
            <label for="rel-norm" class="sr-only">Normalization</label>
            <select id="rel-norm" aria-label="Select drift normalization mode">
              ${['standardized_baseline', 'capacity_normalized', 'robust_rolling_mad', 'adaptive_regime_standardized'].map((n) => `<option value="${n}" ${n === selectedNorm ? 'selected' : ''}>${n}</option>`).join('')}
            </select>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-rel-refresh">Refresh</button>
            <button type="button" class="btn btn-primary btn-sm" id="btn-rel-persist">Run &amp; Snapshot</button>
          </div>
        </div>
        <div class="grid-kpi">${fleetCards}</div>
      </section>

      <section class="card">
        <div class="card-header">
          <div>
            <h2>Scale-Invariant Drift Diagnostics — ${escapeHtml(drift.asset.id)}</h2>
            <p class="card-desc">
              Mode: <span class="mono">${escapeHtml(drift.scaleInvarianceMetadata?.normalization || selectedNorm)}</span> ·
              Ref Std: ${fmtNum(drift.scaleInvarianceMetadata?.refStdPctDc, 2)}% DC ·
              Provenance: <span class="badge badge-neutral">${escapeHtml(drift.provenance || drift.dataMode || 'demo')}</span>
            </p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <span class="badge ${statusBadge(drift.featureDistributionDrift?.severity)}">Feature Shift: ${escapeHtml(drift.featureDistributionDrift?.severity || 'n/a')}</span>
            <span class="badge ${statusBadge(drift.predictionErrorDrift?.status)}">Error Drift: ${escapeHtml(drift.predictionErrorDrift?.status || 'n/a')}</span>
          </div>
        </div>

        ${drift.dataQuality?.warnings?.length ? `
          <div class="banner banner-warn" role="alert" style="margin-bottom:12px;">
            <span><strong>Data Quality Warnings:</strong> ${drift.dataQuality.warnings.map((w) => escapeHtml(w)).join(' · ')}</span>
          </div>
        ` : ''}

        <div class="grid-kpi" style="margin-bottom:12px;">
          <div class="kpi-card">
            <div class="kpi-label">Feature-Distribution Drift (Issuance-Time)</div>
            <div class="kpi-value" style="font-size:18px;">${escapeHtml(drift.featureDistributionDrift?.severity || 'n/a')}</div>
            <div class="kpi-foot">
              Irr PSI: ${fmtNum(drift.featureDistributionDrift?.irradiance?.psi, 3)} ·
              Temp PSI: ${fmtNum(drift.featureDistributionDrift?.ambientTempC?.psi, 3)} ·
              Regime TVD: ${fmtNum(drift.featureDistributionDrift?.regimeFrequencyShift?.tvd, 3)}
            </div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Prediction-Error Drift (Past Residuals)</div>
            <div class="kpi-value" style="font-size:18px;">${escapeHtml(drift.predictionErrorDrift?.status || 'n/a')}</div>
            <div class="kpi-foot">
              RMSE Ratio: ${fmtNum(drift.predictionErrorDrift?.rmseRatio, 2)}× ·
              Bias Shift: ${fmtNum(drift.predictionErrorDrift?.biasShiftPctDc, 2)}% DC ·
              Valid: ${drift.predictionErrorDrift?.validSamples ?? 0}
            </div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Deduplicated Episodes</div>
            <div class="kpi-value">${drift.predictionErrorDrift?.deduplicatedConfirmedEpisodes ?? 0}</div>
            <div class="kpi-foot">4-state hysteresis (no repeat alarms per event)</div>
          </div>
        </div>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Detector</th>
                <th>Current State</th>
                <th class="num">Confirmed Ep.</th>
                <th class="num">Warnings Only</th>
                <th class="num">Unresolved</th>
                <th class="num">Valid / Miss</th>
                <th>SPC Thresholds</th>
              </tr>
            </thead>
            <tbody>${detTableRows || '<tr><td colspan="7">Insufficient telemetry samples (minimum 48 required).</td></tr>'}</tbody>
          </table>
        </div>

        <h3 style="margin:14px 0 8px;font-size:14px;">Persisted Drift Episode History (${escapeHtml(selectedAsset)})</h3>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Detector</th>
                <th>Status</th>
                <th>Direction</th>
                <th>Kind</th>
                <th>Warning</th>
                <th>Confirmed</th>
                <th>Recovered</th>
                <th class="num">Peak Stat</th>
              </tr>
            </thead>
            <tbody>${histRows || '<tr><td colspan="8">No persisted episodes yet. Click "Run &amp; Snapshot" to record an advisory snapshot.</td></tr>'}</tbody>
          </table>
        </div>
      </section>

      <section class="card">
        <div class="card-header">
          <div>
            <h2>Forecast Reliability Shadow Layer (Experimental vs. Operational)</h2>
            <p class="card-desc">Compares operational fallback, demo Ridge, causal ACI uncertainty (24h reveal lag), and cross-site adaptation eligibility.</p>
          </div>
          <span class="badge ${ae.eligible ? 'badge-ok' : 'badge-warn'}">Adaptation: ${escapeHtml(ae.status)}</span>
        </div>

        <div class="banner ${ae.eligible ? 'banner-info' : 'banner-warn'}" style="margin-bottom:12px;">
          <span><strong>Cross-Site Adaptation Gate:</strong> ${escapeHtml(ae.reason)} <em>${escapeHtml(ae.recommendedAction)}</em></span>
        </div>

        <div class="table-wrap" style="margin-bottom:14px;">
          <table>
            <thead>
              <tr>
                <th>Model</th>
                <th>Classification</th>
                <th>Provenance</th>
                <th class="num">Auto-Promoted</th>
              </tr>
            </thead>
            <tbody>${shadowModelRows}</tbody>
          </table>
        </div>

        ${sc ? `
          <div class="grid-kpi" style="margin-bottom:14px;">
            <div class="kpi-card">
              <div class="kpi-label">Shadow Asset Static Conformal</div>
              <div class="kpi-value">${sc.staticConformal.daylightPicp !== null ? `${fmtNum(sc.staticConformal.daylightPicp * 100, 1)}%` : '—'}</div>
              <div class="kpi-foot">Width: ${fmtNum(sc.staticConformal.meanWidthKw, 1)} kW · <span class="badge ${coverageBadge(sc.staticConformal.honestCoverageLabel)}">${escapeHtml(sc.staticConformal.honestCoverageLabel)}</span></div>
            </div>
            <div class="kpi-card ok">
              <div class="kpi-label">Shadow Asset ACI (24h Feedback Lag)</div>
              <div class="kpi-value">${sc.adaptiveConformalAci.daylightPicp !== null ? `${fmtNum(sc.adaptiveConformalAci.daylightPicp * 100, 1)}%` : '—'}</div>
              <div class="kpi-foot">Cal n=${sc.calibrationSamples} · Width: ${fmtNum(sc.adaptiveConformalAci.meanWidthKw, 1)} kW · <span class="badge ${coverageBadge(sc.adaptiveConformalAci.honestCoverageLabel)}">${escapeHtml(sc.adaptiveConformalAci.honestCoverageLabel)}</span></div>
            </div>
            <div class="kpi-card solar">
              <div class="kpi-label">Current Solar Operating Regime</div>
              <div class="kpi-value" style="font-size:18px;">${escapeHtml(shadow.regimeSummary?.currentBucket || 'n/a')}</div>
              <div class="kpi-foot">Nominal target: ${fmtNum(sc.nominalTarget * 100, 0)}% daylight · Feedback delay: ${sc.revealLagHours}h${sc.lowSampleWarning ? ' · Low sample' : ''}</div>
            </div>
          </div>
        ` : ''}

        <div class="two-col-charts" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;margin-bottom:14px;">
          <div>
            <h3 style="margin:0 0 8px;font-size:13px;">Stage 2F Drift Alarm Reduction (Real Sites: Legacy Raw-kW vs. Normalized PH)</h3>
            <div id="chart-drift-comp" style="min-height:200px;"></div>
          </div>
          <div>
            <h3 style="margin:0 0 8px;font-size:13px;">Stage 2E Daylight PICP% (Static vs. ACI, 90% Target)</h3>
            <div id="chart-cal-comp" style="min-height:200px;"></div>
          </div>
        </div>

        <h3 style="margin:0 0 8px;font-size:14px;">Real-World Benchmark Calibration Matrix (PVDAQ 2107 &amp; PVDAQ 9068 — Research Only)</h3>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Site</th>
                <th>NWP</th>
                <th>Method</th>
                <th class="num">Daylight PICP</th>
                <th class="num">Mean Width</th>
                <th class="num">Winkler</th>
                <th>Empirical Verdict</th>
              </tr>
            </thead>
            <tbody>${calTableRows}</tbody>
          </table>
        </div>
      </section>

      ${safetyBench ? `
        <section class="card">
          <div class="card-header">
            <div>
              <h2>Phase 7B: Symmetric Import + Export Safety Guard (Real-World Benchmark)</h2>
              <p class="card-desc">
                Research benchmark only (${escapeHtml(safetyBench.phase)} · 1,152h / 48 paired UTC days per site). Causal closed-loop guard enforces both grid import and export caps with BMS bounds.
              </p>
            </div>
            <span class="badge ${safetyBench.isSymmetricGuard ? 'badge-ok' : 'badge-warn'}">
              ${safetyBench.isSymmetricGuard ? 'Symmetric Import + Export Guard' : 'Export-Only Guard'}
            </span>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Scenario</th>
                  <th>Strategy</th>
                  <th class="num">Unguarded Net / Viol</th>
                  <th class="num">Guarded Net / Viol</th>
                  <th class="num">Exp / Imp Viol</th>
                  <th class="num">Curtail (kWh)</th>
                  <th class="num">Δ vs Naive (Holm adjP)</th>
                </tr>
              </thead>
              <tbody>
                ${safetyBench.scenarios.flatMap((sc) =>
                  sc.rows.map((r) => `
                    <tr>
                      <td class="mono" style="font-size:11.5px;">${escapeHtml(sc.scenario)}</td>
                      <td class="mono" style="font-size:11.5px;">${escapeHtml(r.strategyId)}</td>
                      <td class="num">$${fmtNum(r.unguardedNetUsd, 2)} / ${r.unguardedViolations ?? '—'}</td>
                      <td class="num"><strong>$${fmtNum(r.guardedNetUsd, 2)}</strong> / <span class="badge ${r.guardedViolations === 0 ? 'badge-ok' : 'badge-warn'}">${r.guardedViolations ?? '—'}</span></td>
                      <td class="num">${r.guardedExportViolations ?? '—'} / ${r.guardedImportViolations ?? '—'}</td>
                      <td class="num">${fmtNum(r.curtailedKwh, 1)}</td>
                      <td class="num">${r.deltaVsNaiveUsd !== null ? `${r.deltaVsNaiveUsd >= 0 ? '+' : ''}$${fmtNum(r.deltaVsNaiveUsd, 2)} (${r.holmAdjP !== null ? fmtNum(r.holmAdjP, 4) : 'n/a'})` : 'REF'}</td>
                    </tr>
                  `)
                ).join('')}
              </tbody>
            </table>
          </div>
        </section>
      ` : ''}

      ${seasonalBench ? `
        <section class="card">
          <div class="card-header">
            <div>
              <h2>Phase 7C/7D: Multi-Season Forecasting &amp; Dispatch Shadow Intelligence</h2>
              <p class="card-desc">
                Experimental shadow comparison vs. operational fallback <span class="mono">${escapeHtml(seasonalBench.operationalFallback)}</span>.
                Auto-promotion: <strong>Disabled</strong> · ${escapeHtml(seasonalBench.datasetCoverageNote)}
              </p>
            </div>
            <span class="badge badge-warn">Experimental Shadow (NOT Operational)</span>
          </div>

          <h3 style="margin:0 0 8px;font-size:14px;">PVDAQ 9068 Out-of-Sample Forecast Accuracy (4,975h — Autumn, Winter &amp; Spring)</h3>
          <div class="table-wrap" style="margin-bottom:14px;">
            <table>
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Role</th>
                  <th class="num">All-Hours RMSE / Skill</th>
                  <th class="num">Winter Peak Bias / RMSE / Skill</th>
                  <th class="num">Autumn Peak Bias / Skill</th>
                  <th class="num">Spring Peak Bias / Skill</th>
                </tr>
              </thead>
              <tbody>
                ${(seasonalBench.forecast9068_4975h || []).map((m) => `
                  <tr>
                    <td class="mono" style="font-size:11.5px;">${escapeHtml(m.modelId)}</td>
                    <td><span class="badge ${m.classification === 'operational_fallback' ? 'badge-ok' : 'badge-warn'}">${m.classification === 'operational_fallback' ? 'Operational Fallback' : 'Experimental (Shadow)'}</span></td>
                    <td class="num">${fmtNum(m.allHours?.rmseKw, 2)} kW / ${fmtNum(m.allHours?.skillVsNaive, 3)}</td>
                    <td class="num">${m.winterPeak?.biasKw >= 0 ? '+' : ''}${fmtNum(m.winterPeak?.biasKw, 1)} kW / ${fmtNum(m.winterPeak?.rmseKw, 1)} kW / ${fmtNum(m.winterPeak?.skillVsNaive, 3)}</td>
                    <td class="num">${m.autumnPeak?.biasKw >= 0 ? '+' : ''}${fmtNum(m.autumnPeak?.biasKw, 1)} kW / ${fmtNum(m.autumnPeak?.skillVsNaive, 3)}</td>
                    <td class="num">${m.springPeak?.biasKw >= 0 ? '+' : ''}${fmtNum(m.springPeak?.biasKw, 1)} kW / ${fmtNum(m.springPeak?.skillVsNaive, 3)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>

          ${(seasonalBench.multiSeasonDispatch9068 || []).length ? `
            <h3 style="margin:0 0 8px;font-size:14px;">PVDAQ 9068 Multi-Season Guarded MILP Dispatch (3 Available Out-of-Sample Seasons · Holm-9 Adjusted)</h3>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Season (Days)</th>
                    <th>Strategy</th>
                    <th class="num">Δ vs Naive ($)</th>
                    <th class="num">Peak Bias / Skill</th>
                    <th class="num">Holm-9 adjP</th>
                    <th>Sig (α=0.05)</th>
                  </tr>
                </thead>
                <tbody>
                  ${seasonalBench.multiSeasonDispatch9068.flatMap((sc) =>
                    (sc.comparisons || []).map((c) => `
                      <tr>
                        <td class="mono" style="font-size:11.5px;">${escapeHtml(sc.season)} (${sc.pairedDays}d)</td>
                        <td class="mono" style="font-size:11.5px;">${escapeHtml(c.strategyId)}</td>
                        <td class="num">${c.deltaVsNaiveUsd >= 0 ? '+' : ''}$${fmtNum(c.deltaVsNaiveUsd, 2)}</td>
                        <td class="num">${c.peakBiasKw >= 0 ? '+' : ''}${fmtNum(c.peakBiasKw, 1)} kW / ${fmtNum(c.peakSkillVsNaive, 3)}</td>
                        <td class="num">${c.globalHolm9AdjP !== null ? fmtNum(c.globalHolm9AdjP, 4) : 'n/a'}</td>
                        <td><span class="badge ${c.globalHolm9Sig05 ? 'badge-ok' : 'badge-neutral'}">${c.globalHolm9Sig05 ? 'Yes' : 'No'}</span></td>
                      </tr>
                    `)
                  ).join('')}
                </tbody>
              </table>
            </div>
          ` : ''}
        </section>
      ` : ''}

      ${intel ? `
        <section class="card">
          <div class="card-header">
            <div>
              <h2>Phase 8: Predictive Maintenance Risk &amp; Multi-Asset Intelligence</h2>
              <p class="card-desc">
                ${escapeHtml(intel.predictiveMaintenance?.disclaimer || 'Anomaly detection and risk scoring ONLY — NOT verified failure-time prediction.')}
              </p>
            </div>
            <span class="badge badge-warn">Risk Scoring Only (Not Failure Prediction)</span>
          </div>

          <div class="grid-kpi" style="margin-bottom:14px;">
            <div class="kpi-card solar">
              <div class="kpi-label">Solar–Wind Complementarity</div>
              <div class="kpi-value">${intel.multiAsset?.complementarityIndex !== null ? fmtNum(intel.multiAsset.complementarityIndex, 2) : '—'}</div>
              <div class="kpi-foot">Pearson r = ${intel.multiAsset?.correlations?.solarVsWind?.r ?? '—'} (n=${intel.multiAsset?.correlations?.solarVsWind?.samples ?? 0})</div>
            </div>
            <div class="kpi-card ${intel.multiAsset?.pvPeerDivergence?.divergent ? 'crit' : 'ok'}">
              <div class="kpi-label">PV Peer Consistency</div>
              <div class="kpi-value" style="font-size:18px;">${intel.multiAsset?.pvPeerDivergence?.divergent ? 'Divergent' : 'Aligned'}</div>
              <div class="kpi-foot">Mean CF diff: ${intel.multiAsset?.pvPeerDivergence?.meanCapacityFactorDiff !== null && intel.multiAsset?.pvPeerDivergence?.meanCapacityFactorDiff !== undefined ? `${fmtNum(intel.multiAsset.pvPeerDivergence.meanCapacityFactorDiff * 100, 1)}%` : '—'}</div>
            </div>
            <div class="kpi-card battery">
              <div class="kpi-label">Highest Risk Asset (Demo)</div>
              <div class="kpi-value" style="font-size:18px;">${escapeHtml(intel.predictiveMaintenance?.highestRiskAsset || '—')}</div>
              <div class="kpi-foot">MAD outliers + MK trend + fault density</div>
            </div>
            ${intel.kelmarshScadaValidation?.sufficientData ? `
              <div class="kpi-card wind">
                <div class="kpi-label">Kelmarsh Real SCADA Alignment</div>
                <div class="kpi-value">${fmtNum((intel.kelmarshScadaValidation.stopEventAlignment?.precision || 0) * 100, 1)}%<span class="kpi-unit">prec</span></div>
                <div class="kpi-foot">TP ${intel.kelmarshScadaValidation.stopEventAlignment.tp} / FP ${intel.kelmarshScadaValidation.stopEventAlignment.fp} vs ${intel.kelmarshScadaValidation.anomalyCounts.recordedStopHours} real stop hrs</div>
              </div>
            ` : ''}
          </div>

          <div class="table-wrap" style="margin-bottom:12px;">
            <table>
              <thead>
                <tr>
                  <th>Asset</th>
                  <th>Provenance</th>
                  <th class="num">Risk Score</th>
                  <th>Tier</th>
                  <th>Explainable Factors</th>
                  <th>Recommended Action</th>
                </tr>
              </thead>
              <tbody>
                ${(intel.predictiveMaintenance?.assessments || []).map((a) => `
                  <tr>
                    <td><strong>${escapeHtml(a.assetId)}</strong><br><span style="font-size:11px;color:var(--text-muted);">${escapeHtml(a.type)}</span></td>
                    <td><span class="badge badge-neutral">${escapeHtml((a.provenance || []).join(', '))}</span></td>
                    <td class="num"><strong>${fmtNum(a.riskScore, 1)}</strong> / 100</td>
                    <td><span class="badge ${a.riskTier === 'high' ? 'badge-critical' : a.riskTier === 'elevated' ? 'badge-warn' : a.riskTier === 'moderate' ? 'badge-info' : 'badge-ok'}">${escapeHtml(a.riskTier)}</span></td>
                    <td class="admin-meta-cell">${escapeHtml((a.explainableFactors || []).join(' · '))}</td>
                    <td class="admin-meta-cell">${escapeHtml(a.recommendation)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>

          ${(intel.multiAsset?.insights || []).length ? `
            <ul class="note-list">
              ${intel.multiAsset.insights.map((ins) => `<li>${escapeHtml(ins)}</li>`).join('')}
            </ul>
          ` : ''}
        </section>
      ` : ''}

      ${batch2 ? `
        <section class="card">
          <div class="card-header">
            <div>
              <h2>Batch 2 (Phases 8C &amp; 9): Wind SCADA PdM Fusion &amp; Multi-Asset Coordination</h2>
              <p class="card-desc">
                Multi-signal stop-event alignment on real Kelmarsh WT1 2017 SCADA plus live fleet coordination and separate-site solar–wind diurnal complementarity.
              </p>
            </div>
            <span class="badge badge-warn">Advisory Only · Not Failure Prediction</span>
          </div>

          ${batch2.trackA_advancedWindPdm?.sufficientData ? `
            <h3 style="margin:0 0 8px;font-size:14px;">Phase 8C: Kelmarsh WT1 Multi-Signal SCADA Anomaly Modes (n=${batch2.trackA_advancedWindPdm.evalSamples} eval hrs)</h3>
            <div class="grid-kpi" style="margin-bottom:12px;">
              <div class="kpi-card wind">
                <div class="kpi-label">Balanced Fusion Recall / F1</div>
                <div class="kpi-value">${fmtNum((batch2.trackA_advancedWindPdm.metricsByMode?.balanced_fusion?.recall || 0) * 100, 1)}%<span class="kpi-unit">F1 ${fmtNum((batch2.trackA_advancedWindPdm.metricsByMode?.balanced_fusion?.f1 || 0) * 100, 1)}%</span></div>
                <div class="kpi-foot">Prec: ${fmtNum((batch2.trackA_advancedWindPdm.metricsByMode?.balanced_fusion?.precision || 0) * 100, 1)}% · FPR: ${fmtNum((batch2.trackA_advancedWindPdm.metricsByMode?.balanced_fusion?.fpr || 0) * 100, 2)}%</div>
              </div>
              <div class="kpi-card ok">
                <div class="kpi-label">High-Precision Mode</div>
                <div class="kpi-value">${fmtNum((batch2.trackA_advancedWindPdm.metricsByMode?.high_precision?.precision || 0) * 100, 1)}%<span class="kpi-unit">prec</span></div>
                <div class="kpi-foot">Recall: ${fmtNum((batch2.trackA_advancedWindPdm.metricsByMode?.high_precision?.recall || 0) * 100, 1)}% · FPR: ${fmtNum((batch2.trackA_advancedWindPdm.metricsByMode?.high_precision?.fpr || 0) * 100, 2)}%</div>
              </div>
              <div class="kpi-card battery">
                <div class="kpi-label">SCADA Sensor Health Score</div>
                <div class="kpi-value">${fmtNum(batch2.trackA_advancedWindPdm.sensorHealth?.healthScore, 1)}<span class="kpi-unit">/ 100</span></div>
                <div class="kpi-foot">Stuck wind: ${batch2.trackA_advancedWindPdm.sensorHealth?.stuckAnemometerHours ?? 0}h · Partial: ${fmtNum(batch2.trackA_advancedWindPdm.sensorHealth?.partialSampleRatePct, 2)}%</div>
              </div>
              ${batch2.liveFleetCoordination?.sufficientData ? `
                <div class="kpi-card solar">
                  <div class="kpi-label">Live Self-Consumption (Demo)</div>
                  <div class="kpi-value">${fmtNum(batch2.liveFleetCoordination.coordination?.selfConsumptionPct, 1)}%</div>
                  <div class="kpi-foot">Batt–NetLoad r=${batch2.liveFleetCoordination.coordination?.batteryVsNetLoadCorr ?? '—'} · Ramp: ${fmtNum(batch2.liveFleetCoordination.coordination?.meanGenRampKw, 1)}→${fmtNum(batch2.liveFleetCoordination.coordination?.meanNetRampKw, 1)} kW</div>
                </div>
              ` : ''}
            </div>

            <div class="table-wrap" style="margin-bottom:12px;">
              <table>
                <thead>
                  <tr>
                    <th>Detector Mode</th>
                    <th class="num">TP / FP / FN</th>
                    <th class="num">Precision</th>
                    <th class="num">Recall</th>
                    <th class="num">F1</th>
                    <th class="num">FPR</th>
                  </tr>
                </thead>
                <tbody>
                  ${Object.entries(batch2.trackA_advancedWindPdm.metricsByMode || {}).map(([modeId, m]) => `
                    <tr>
                      <td class="mono" style="font-size:11.5px;">${escapeHtml(modeId)}</td>
                      <td class="num">${m.tp} / ${m.fp} / ${m.fn}</td>
                      <td class="num">${m.precision !== null ? `${fmtNum(m.precision * 100, 1)}%` : '—'}</td>
                      <td class="num">${m.recall !== null ? `${fmtNum(m.recall * 100, 1)}%` : '—'}</td>
                      <td class="num"><strong>${m.f1 !== null ? `${fmtNum(m.f1 * 100, 1)}%` : '—'}</strong></td>
                      <td class="num">${m.fpr !== null ? `${fmtNum(m.fpr * 100, 2)}%` : '—'}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          ` : ''}

          ${batch2.trackB_complementarity ? `
            <h3 style="margin:0 0 8px;font-size:14px;">Phase 9: Illustrative Diurnal Complementarity <span class="badge badge-neutral" style="font-weight:400;">Separate Physical Sites</span></h3>
            <div class="table-wrap" style="margin-bottom:10px;">
              <table>
                <thead>
                  <tr>
                    <th>Pair (Separate Sites)</th>
                    <th class="num">Diurnal r</th>
                    <th class="num">Complementarity</th>
                    <th class="num">Variance Smoothing</th>
                    <th class="num">Night Hrs Wind ≥ 20% CF</th>
                  </tr>
                </thead>
                <tbody>
                  ${Object.values(batch2.trackB_complementarity).map((c) => `
                    <tr>
                      <td>${escapeHtml(c.windLabel)} + ${escapeHtml(c.solarLabel)}</td>
                      <td class="num">${c.diurnalPearsonR ?? '—'}</td>
                      <td class="num">${fmtNum(c.complementarityIndex, 3)}</td>
                      <td class="num"><strong>${c.varianceSmoothingPct !== null ? `${fmtNum(c.varianceSmoothingPct, 1)}%` : '—'}</strong></td>
                      <td class="num">${escapeHtml(c.nightHoursWithWindCfGe20Pct || '—')}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          ` : ''}

          ${[...(batch2.trackA_advancedWindPdm?.recommendations || []), ...(batch2.liveFleetCoordination?.insights || [])].length ? `
            <ul class="note-list">
              ${[...(batch2.trackA_advancedWindPdm?.recommendations || []), ...(batch2.liveFleetCoordination?.insights || [])].map((rec) => `<li>${escapeHtml(rec)}</li>`).join('')}
            </ul>
          ` : ''}
        </section>
      ` : ''}

      <section class="card">
        <div class="card-header">
          <div>
            <h2>Operational Decision Transparency (4-Layer Epistemic Separation)</h2>
            <p class="card-desc">Separates measured observations, causal forecasts, advisory dispatch simulations, and analytical economic assumptions.</p>
          </div>
          <span class="badge badge-warn">Simulated Estimate — NOT Actual Savings</span>
        </div>

        <form id="rel-explain-form" class="form-grid" style="margin-bottom:14px;align-items:end;">
          <div class="field"><label for="ex-model">Forecast Model</label><select id="ex-model" name="modelUsed">
            <option value="seasonal_naive_24h" ${explainState.modelUsed === 'seasonal_naive_24h' ? 'selected' : ''}>seasonal_naive_24h (Fallback)</option>
            <option value="demo_operational_ridge" ${explainState.modelUsed === 'demo_operational_ridge' ? 'selected' : ''}>demo_operational_ridge (Shadow)</option>
          </select></div>
          <div class="field"><label for="ex-soc">Battery SoC (%)</label><input id="ex-soc" type="number" name="batterySocPct" min="0" max="100" value="${explainState.batterySocPct}"></div>
          <div class="field"><label for="ex-load">Forecast Load (kW)</label><input id="ex-load" type="number" name="forecastLoadKw" min="0" max="5000" value="${explainState.forecastLoadKw}"></div>
          <div class="field"><label for="ex-dec">Action kW (+Chg/-Dis)</label><input id="ex-dec" type="number" name="decisionKw" min="-1000" max="1000" value="${explainState.decisionKw}"></div>
          <div class="field"><label for="ex-cap">Export Cap (kW)</label><input id="ex-cap" type="number" name="exportCapKw" min="1" max="10000" value="${explainState.exportCapKw}"></div>
          <div><button type="submit" class="btn btn-primary btn-sm" style="width:100%;">Explain Decision</button></div>
        </form>

        <div class="grid-kpi">
          <div class="kpi-card load">
            <div class="kpi-label">1. Measured Observations</div>
            <div class="kpi-value" style="font-size:18px;">${ex.measuredObservations.solarLatestKw !== null ? `${fmtNum(ex.measuredObservations.solarLatestKw, 1)} kW` : '—'}</div>
            <div class="kpi-foot">Source: <span class="mono">${escapeHtml(ex.measuredObservations.dataProvenance)}</span> · Battery SoC: ${ex.measuredObservations.batteryLatestSocPct ?? '—'}%</div>
          </div>
          <div class="kpi-card solar">
            <div class="kpi-label">2. Forecast Input &amp; Uncertainty</div>
            <div class="kpi-value" style="font-size:18px;">${fmtNum(ex.forecasts.forecastGenKw, 1)} kW</div>
            <div class="kpi-foot">
              Model: <span class="mono">${escapeHtml(ex.forecasts.modelIdentity)}</span> ·
              Band: [${fmtNum(ex.forecasts.uncertaintyIntervalKw.lower, 1)}, ${fmtNum(ex.forecasts.uncertaintyIntervalKw.upper, 1)}] kW ·
              Regime: ${escapeHtml(ex.forecasts.solarOperatingRegime)}
            </div>
          </div>
          <div class="kpi-card battery">
            <div class="kpi-label">3. Simulated Dispatch</div>
            <div class="kpi-value" style="font-size:18px;text-transform:capitalize;">${escapeHtml(ex.simulations.recommendedAction)} (${fmtNum(ex.simulations.batteryPowerKw, 1)} kW)</div>
            <div class="kpi-foot">
              Import: ${fmtNum(ex.simulations.gridImportKw, 1)} kW · Export: ${fmtNum(ex.simulations.gridExportKw, 1)}/${fmtNum(ex.simulations.exportCapKw, 0)} kW ·
              Curtail: ${fmtNum(ex.simulations.expectedCurtailmentKw, 1)} kW
            </div>
          </div>
          <div class="kpi-card ok">
            <div class="kpi-label">4. Economic Assumptions (Hourly)</div>
            <div class="kpi-value" style="font-size:18px;">${escapeHtml(ex.economicAssumptions.currencySymbol)}${fmtNum(ex.economicAssumptions.estimatedNetHourlyCost, 2)}</div>
            <div class="kpi-foot">Tariff: ${escapeHtml(ex.economicAssumptions.currencySymbol)}${ex.economicAssumptions.appliedTariffPerKwh}/kWh · Deg: ${ex.economicAssumptions.assumedDegradationCostPerKwh}/kWh · <em>Not billed savings</em></div>
          </div>
        </div>
        <p style="margin:10px 0 0;font-size:12px;color:var(--text-muted);">${escapeHtml(ex.economicAssumptions.disclaimer)}</p>
      </section>
    `;

    // Render SVG comparison charts using existing zero-dep charts.js
    const driftEl = root.querySelector('#chart-drift-comp');
    if (driftEl && driftComp.length) {
      const driftItems = [];
      for (const d of driftComp) {
        const tag = d.siteId.replace('pvdaq_', '').replace('_gfs', '');
        driftItems.push({ label: `${tag} Legacy Raw-kW PH`, value: d.legacyRawKwAlarms || 0, color: '#dc2626', display: `${d.legacyRawKwAlarms || 0} alarms` });
        driftItems.push({ label: `${tag} Normalized PH`, value: d.stdBaselinePhEpisodes ?? 0, color: '#0d9488', display: `${d.stdBaselinePhEpisodes ?? 0} ep.` });
        driftItems.push({ label: `${tag} EWMA Control`, value: d.stdBaselineEwmaEpisodes ?? 0, color: '#2563eb', display: `${d.stdBaselineEwmaEpisodes ?? 0} ep.` });
      }
      renderBarChart(driftEl, {
        items: driftItems,
        ariaLabel: 'Legacy raw-kW Page-Hinkley alarms versus scale-invariant deduplicated episodes',
      });
    }

    const calEl = root.querySelector('#chart-cal-comp');
    if (calEl && calRows.length) {
      const calItems = [];
      for (const c of calRows) {
        const tag = `${c.siteId.replace('pvdaq_', '')}/${c.nwpModel.split('_')[0].toUpperCase()}`;
        const isAci = c.method === 'aci_336h_g0_02';
        const pct = (c.daylightPicp || 0) * 100;
        calItems.push({
          label: `${tag} ${isAci ? 'ACI' : 'Static'}`,
          value: pct,
          color: isAci ? '#059669' : '#94a3b8',
          display: `${fmtNum(pct, 1)}%`,
        });
      }
      renderBarChart(calEl, {
        items: calItems,
        ariaLabel: 'Daylight prediction interval coverage percentage comparing static conformal versus ACI',
      });
    }

    // Bind controls
    root.querySelector('#rel-asset')?.addEventListener('change', (e) => {
      selectedAsset = e.target.value;
      loadAndRender();
    });
    root.querySelector('#rel-norm')?.addEventListener('change', (e) => {
      selectedNorm = e.target.value;
      loadAndRender();
    });
    root.querySelector('#btn-rel-refresh')?.addEventListener('click', () => loadAndRender());
    root.querySelector('#btn-rel-persist')?.addEventListener('click', async () => {
      try {
        await loadAndRender({ persist: true });
        showToast(`Advisory drift & shadow snapshot persisted for ${selectedAsset}.`, 'ok');
      } catch (err) {
        showToast(err.message || 'Unable to persist snapshot.', 'error');
      }
    });
    root.querySelector('#rel-explain-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      explainState = {
        modelUsed: String(fd.get('modelUsed') || 'seasonal_naive_24h'),
        batterySocPct: Number(fd.get('batterySocPct') || 55),
        forecastLoadKw: Number(fd.get('forecastLoadKw') || 45),
        decisionKw: Number(fd.get('decisionKw') || 0),
        exportCapKw: Number(fd.get('exportCapKw') || 100),
        aciRadiusKw: 12,
      };
      loadAndRender();
    });
  }

  await loadAndRender();
}
