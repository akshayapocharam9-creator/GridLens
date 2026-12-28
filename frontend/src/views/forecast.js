import { api } from '../api.js';
import { renderBarChart, renderLineChart } from '../charts.js';
import { state } from '../state.js';
import { escapeHtml, fmtNum, fmtTimeShort } from '../utils.js';

function fmtPeriod(p) {
  if (!p) return '—';
  return `${String(p.from || '').slice(0, 10)} → ${String(p.to || '').slice(0, 10)} (${p.samples})`;
}

function renderBenchmarkCard(track, accentClass) {
  const horizons = ['1h', '6h', '24h'];
  const directRows = horizons.map((hk) => {
    const d = track.historyOnlyDirect.horizons[hk]?.allHours;
    const r = track.historyOnlyRecursive.horizons[hk]?.allHours;
    if (!d || !r) return '';
    const dm = d.model;
    const rm = r.model;
    const b24 = d.baselines.seasonal_naive_24h;
    const picpFull = dm.intervals?.conformalFullVal;
    const picpRec = dm.intervals?.conformalRecent30dVal;
    return `
      <tr>
        <td><strong>${hk}</strong><br><span style="font-size:11px;color:var(--text-muted);">n=${d.samples}</span></td>
        <td class="num"><strong>${fmtNum(dm.rmse, 1)}</strong><br><span style="font-size:11px;color:var(--text-muted);">Rec: ${fmtNum(rm.rmse, 1)}</span></td>
        <td class="num">${fmtNum(b24.rmse, 1)}</td>
        <td class="num">${fmtNum(dm.nmaePct, 2)}%</td>
        <td class="num">${fmtNum(dm.r2, 3)}</td>
        <td class="num">${dm.skillScore >= 0 ? '+' : ''}${fmtNum(dm.skillScore, 3)}<br><span style="font-size:11px;color:var(--text-muted);">Rec: ${rm.skillScore >= 0 ? '+' : ''}${fmtNum(rm.skillScore, 3)}</span></td>
        <td class="num">${picpFull ? `${fmtNum(picpFull.picpPct, 1)}%` : '—'}<br><span style="font-size:11px;color:var(--text-muted);">30d: ${picpRec ? `${fmtNum(picpRec.picpPct, 1)}%` : '—'}</span></td>
        <td class="num">${picpRec ? `${fmtNum(picpRec.meanWidthKw, 0)} kW` : '—'}</td>
      </tr>
    `;
  }).join('');

  const oracle = track.weatherOracleDiagnostic;
  const oracleAll = oracle?.allHours;
  const dq = track.dataQualitySummary || {};

  return `
    <article class="card">
      <div class="card-header">
        <div>
          <h2>${escapeHtml(track.assetType === 'wind' ? 'Wind' : 'Solar')} Real Historical Benchmark — ${escapeHtml(track.assetId)}</h2>
          <p class="card-desc">
            ${escapeHtml(track.datasetName)} · ${escapeHtml(track.location)} · ${fmtNum(track.ratedCapacityKw, 0)} kW ·
            DOI: <span class="mono">${escapeHtml(track.doi)}</span> · ${escapeHtml(track.license)}
          </p>
        </div>
        <span class="badge badge-${escapeHtml(accentClass)}">Real Historical Benchmark (History-Only)</span>
      </div>

      <div class="banner banner-info" style="margin-bottom:12px;">
        <span>
          <strong>Train:</strong> ${escapeHtml(fmtPeriod(track.periods.train))} ·
          <strong>Val:</strong> ${escapeHtml(fmtPeriod(track.periods.validation))} ·
          <strong>Test:</strong> ${escapeHtml(fmtPeriod(track.periods.test))} (UTC, purged split)
          ${track.solarNightClampApplied ? ' · Astronomical night clamp active (zero weather data)' : ''}
        </span>
      </div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Horizon</th>
              <th class="num">Direct RMSE (kW)</th>
              <th class="num">24h Naive RMSE</th>
              <th class="num">nMAE</th>
              <th class="num">R²</th>
              <th class="num">Skill vs 24h</th>
              <th class="num">Measured PICP*</th>
              <th class="num">30d Width</th>
            </tr>
          </thead>
          <tbody>${directRows}</tbody>
        </table>
      </div>

      <div style="margin-top:10px;font-size:12px;color:var(--text-secondary);">
        <strong>*Interval note:</strong> Nominal target is 90%, calibrated strictly on <strong>validation residuals only</strong> (comparing full-validation vs. recent-30-day conformal window; never claim 90% when measured PICP differs).
        <strong>Data quality:</strong> ${dq.usableOneStepLagAlignedHours ?? '—'} usable aligned hrs · ${dq.skippedIncompleteHours ?? 0} incomplete skipped · ${dq.skippedMissingWeatherForOracle ?? 0} missing weather skipped.
        ${track.noteOnNist ? `<br><span style="color:var(--text-muted);">${escapeHtml(track.noteOnNist)}</span>` : ''}
      </div>

      ${oracleAll ? `
        <div class="banner banner-warn" style="margin-top:12px;">
          <span>
            <span class="badge badge-warn" style="margin-right:6px;">Oracle Diagnostic (NOT Operational)</span>
            Observed target-hour weather upper bound (n=${oracleAll.samples}):
            RMSE <strong>${fmtNum(oracleAll.rmse, 2)} kW</strong>,
            nMAE <strong>${fmtNum(oracleAll.nmaePct, 2)}%</strong>,
            R² <strong>${fmtNum(oracleAll.r2, 4)}</strong>,
            measured PICP <strong>${fmtNum(oracleAll.interval90?.picpPct, 1)}%</strong>.
            Unavailable at real forecast issue time.
          </span>
        </div>
      ` : ''}
    </article>
  `;
}

export async function renderForecast(root) {
  const [{ assets }, benchData, p8Bench, p8bBench, batch2] = await Promise.all([
    api.assets(),
    api.benchmarks().catch(() => null),
    api.intelligenceForecastBenchmarks().catch(() => null),
    api.intelligencePhase8b().catch(() => null),
    api.intelligenceBatch2(168).catch(() => null),
  ]);
  const forecastable = assets.filter((a) => a.type !== 'battery');
  if (!forecastable.some((a) => a.id === state.forecastAssetId) && forecastable.length) {
    state.forecastAssetId = forecastable[0].id;
  }

  let trainRatio = 0.75;
  let lambda = 1.5;

  async function loadAndDraw() {
    root.innerHTML = `<div class="loading-state">Training &amp; evaluating forecasting models…</div>`;
    const res = await api.forecast({ assetId: state.forecastAssetId, trainRatio, lambda });
    const bm = res.bestModel;
    const isActualNwp = Boolean(res.weatherContext?.isActualNwpForecast);
    const weatherFetched = res.weatherContext?.fetchedAt ? fmtTimeShort(res.weatherContext.fetchedAt) : '—';

    root.innerHTML = `
      <section class="card">
        <div class="card-header">
          <div>
            <h2>AI Generation &amp; Load Forecasting Workbench</h2>
            <p class="card-desc">Interactive demonstration on physics-simulated microgrid assets — see Real-World Historical Benchmarks below for field-measured accuracy</p>
          </div>
          <div class="inline-controls">
            <span class="badge badge-warn">Synthetic Demo (Oracle Weather Backtest)</span>
            <span class="badge ${isActualNwp ? 'badge-ok' : 'badge-neutral'}">
              ${isActualNwp ? 'Weather-Informed Forecast (NWP)' : 'Climatology Fallback (NOT NWP)'}
            </span>
          </div>
        </div>

        <div class="banner banner-warn" style="margin-bottom:14px;">
          <span>
            <strong>Provenance disclaimer:</strong> Asset <code>${escapeHtml(res.assetId)}</code> runs on <code>simulated_iot</code> demo telemetry.
            Its backtest below uses observed weather covariates (<strong>Oracle Diagnostic — NOT real-world operational accuracy</strong>) and in-sample training residual intervals.
          </span>
        </div>

        <form id="fc-controls" class="form-grid">
          <div class="field">
            <label for="fc-asset">Demo Asset</label>
            <select id="fc-asset">
              ${forecastable.map((a) => `<option value="${escapeHtml(a.id)}" ${a.id === state.forecastAssetId ? 'selected' : ''}>${escapeHtml(a.id)} — ${escapeHtml(a.name)}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label for="fc-ratio">Train Split Ratio</label>
            <select id="fc-ratio">
              <option value="0.65" ${trainRatio === 0.65 ? 'selected' : ''}>65% Train / 35% Test</option>
              <option value="0.75" ${trainRatio === 0.75 ? 'selected' : ''}>75% Train / 25% Test</option>
              <option value="0.80" ${trainRatio === 0.8 ? 'selected' : ''}>80% Train / 20% Test</option>
            </select>
          </div>
          <div class="field">
            <label for="fc-lambda">Ridge Regularization (λ)</label>
            <select id="fc-lambda">
              <option value="0.1" ${lambda === 0.1 ? 'selected' : ''}>0.1 (low penalty)</option>
              <option value="1.5" ${lambda === 1.5 ? 'selected' : ''}>1.5 (balanced)</option>
              <option value="10" ${lambda === 10 ? 'selected' : ''}>10.0 (strong shrinkage)</option>
            </select>
          </div>
          <div class="field" style="justify-content:flex-end;">
            <button type="submit" class="btn btn-primary">Re-run Demo Evaluation</button>
          </div>
        </form>
      </section>

      <section class="grid-kpi">
        <div class="kpi-card ok">
          <div class="kpi-label">Best Demo Model (Oracle)</div>
          <div class="kpi-value" style="font-size:16px;line-height:1.3;">${escapeHtml(bm.name)}</div>
          <div class="kpi-foot">${escapeHtml(bm.family)} · observed weather</div>
        </div>
        <div class="kpi-card battery">
          <div class="kpi-label">Demo Backtest RMSE</div>
          <div class="kpi-value">${fmtNum(bm.rmse, 2)}<span class="kpi-unit">kW</span></div>
          <div class="kpi-foot">MAE: ${fmtNum(bm.mae, 2)} kW · nMAE: ${fmtNum(bm.nmaePct, 1)}%</div>
        </div>
        <div class="kpi-card wind">
          <div class="kpi-label">Demo Coefficient R²</div>
          <div class="kpi-value">${fmtNum(bm.r2, 3)}</div>
          <div class="kpi-foot">Skill vs 24h Naive: ${bm.skillScore !== null ? fmtNum(bm.skillScore, 3) : '—'}</div>
        </div>
        <div class="kpi-card solar">
          <div class="kpi-label">Demo Train / Test Rows</div>
          <div class="kpi-value">${res.split.trainSamples}<span class="kpi-unit">/ ${res.split.testSamples}</span></div>
          <div class="kpi-foot">1-step oracle · train-fit scaler</div>
        </div>
      </section>

      <section class="card">
        <div class="card-header">
          <div>
            <h2>Synthetic Demo Backtest: Actual vs. Oracle Diagnostic Prediction</h2>
            <p class="card-desc">
              Test period: ${escapeHtml(String(res.split.testRange.from).slice(0, 10))} → ${escapeHtml(String(res.split.testRange.to).slice(0, 10))} UTC ·
              Shaded band uses in-sample train residuals (q05: ${res.split.predictionInterval.q05} kW, q95: +${res.split.predictionInterval.q95} kW) — not calibrated coverage.
            </p>
          </div>
          <span class="badge badge-warn">Oracle Diagnostic (NOT Operational)</span>
        </div>
        <div class="chart-box" id="fc-backtest-chart"></div>
      </section>

      <section class="grid-2">
        <div class="card">
          <div class="card-header"><h2>Demo Model Leaderboard (1-Step Oracle Backtest)</h2></div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Model</th>
                  <th class="num">RMSE (kW)</th>
                  <th class="num">MAE (kW)</th>
                  <th class="num">nMAE (%)</th>
                  <th class="num">MAPE* (%)</th>
                  <th class="num">R²</th>
                  <th class="num">Skill</th>
                </tr>
              </thead>
              <tbody>
                ${res.leaderboard.map((m, idx) => `
                  <tr>
                    <td><strong>${idx === 0 ? '★ ' : ''}${escapeHtml(m.name)}</strong><br><span style="font-size:11px;color:var(--text-muted);">${escapeHtml(m.family)}</span></td>
                    <td class="num">${fmtNum(m.rmse, 3)}</td>
                    <td class="num">${fmtNum(m.mae, 3)}</td>
                    <td class="num">${fmtNum(m.nmaePct, 2)}</td>
                    <td class="num">${m.mapePct !== null ? fmtNum(m.mapePct, 1) : '—'}</td>
                    <td class="num">${fmtNum(m.r2, 4)}</td>
                    <td class="num">${m.skillScore !== null ? fmtNum(m.skillScore, 3) : '—'}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>

        <div class="card">
          <div class="card-header"><h2>Standardized Feature Weights (Demo Ridge)</h2></div>
          <div id="fc-coef-chart"></div>
        </div>
      </section>

      <section class="grid-2-1">
        <div class="card">
          <div class="card-header">
            <div>
              <h2>${isActualNwp ? 'Next 24-Hour Weather-Informed Projection (NWP)' : 'Next 24-Hour Climatology-Fallback Demo Projection'}</h2>
              <p class="card-desc">
                Weather source: <code>${escapeHtml(res.weatherContext.source)}</code> · Retrieved: ${escapeHtml(weatherFetched)} ·
                ${isActualNwp ? 'Uses live Open-Meteo forecast feed (not observed archive).' : 'Live NWP unavailable — NOT a weather-informed forecast.'}
              </p>
            </div>
          </div>
          <div class="chart-box" id="fc-forward-chart"></div>
        </div>
        <div class="card">
          <div class="card-header"><h2>Methodology &amp; Known Limitations</h2></div>
          <ul class="note-list">
            ${res.limitations.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}
          </ul>
        </div>
      </section>

      ${benchData ? `
        <section style="display:flex;flex-direction:column;gap:16px;">
          <div class="banner banner-ok">
            <span>
              <strong>Real-World Historical Benchmarks (Strictly Separate Physical Sites):</strong>
              Purged 3-way chronological splits (train / validation / held-out test), independent Direct vs. Recursive 1h/6h/24h models, validation-only conformal PICP%.
            </span>
            <span class="mono" style="font-size:11px;">schema v${escapeHtml(benchData.schemaVersion)}</span>
          </div>
          ${renderBenchmarkCard(benchData.tracks.wind, 'wind')}
          ${renderBenchmarkCard(benchData.tracks.solar, 'solar')}
        </section>
      ` : `
        <section class="card"><div class="empty-state">Real-world benchmark results unavailable from /api/benchmarks.</div></section>
      `}

      ${p8Bench ? `
        <section class="card">
          <div class="card-header">
            <div>
              <h2>Phase 8: Multi-Horizon Direct Forecasting (Ridge vs. GBR vs. Ensemble)</h2>
              <p class="card-desc">
                Purged chronological train/val/test splits · Zero future weather oracle · Conformal 90% PICP from validation residuals · Not auto-promoted.
              </p>
            </div>
            <span class="badge badge-warn">Research Shadow (NOT Operational)</span>
          </div>
          ${[['Kelmarsh WT1 2017 (Wind, 2,050 kW)', p8Bench.wind], ['NREL PVDAQ 2107 GFS (Solar, 893 kW DC)', p8Bench.solar]].map(([title, track]) => `
            <h3 style="margin:12px 0 8px;font-size:14px;">${escapeHtml(title)} <span class="mono" style="font-size:11px;color:var(--text-muted);">DOI ${escapeHtml(track.doi)}</span></h3>
            <div class="table-wrap" style="margin-bottom:8px;">
              <table>
                <thead>
                  <tr>
                    <th>Horizon</th>
                    <th>Model</th>
                    <th class="num">RMSE (kW)</th>
                    <th class="num">MAE (kW)</th>
                    <th class="num">Skill vs Naive</th>
                    <th class="num">PICP 90%</th>
                    <th class="num">Mean Width</th>
                    <th class="num">Holm adjP</th>
                  </tr>
                </thead>
                <tbody>
                  ${Object.values(track.horizons || {}).flatMap((hv) =>
                    Object.entries(hv.models || {}).map(([mid, mv]) => {
                      const st = hv.statsVsNaiveDailySe?.[mid];
                      return `
                        <tr>
                          <td class="mono">${hv.horizonHours}h</td>
                          <td class="mono" style="font-size:11.5px;">${escapeHtml(mid)}</td>
                          <td class="num"><strong>${fmtNum(mv.rmseKw, 2)}</strong></td>
                          <td class="num">${fmtNum(mv.maeKw, 2)}</td>
                          <td class="num">${fmtNum(mv.skillVsNaive, 4)}</td>
                          <td class="num">${fmtNum(mv.picp90Pct, 1)}%</td>
                          <td class="num">${fmtNum(mv.meanWidthKw, 1)} kW</td>
                          <td class="num">${st ? `${fmtNum(st.holmAdjP, 4)}${st.rejectAt05 ? ' ★' : ''}` : 'REF'}</td>
                        </tr>
                      `;
                    })
                  ).join('')}
                </tbody>
              </table>
            </div>
          `).join('')}
        </section>
      ` : ''}

      ${p8bBench?.sites ? `
        <section class="card">
          <div class="card-header">
            <div>
              <h2>Phase 8B: Adaptive Conformal Intervals (ACI 24h Lag) &amp; Guarded MILP Dispatch</h2>
              <p class="card-desc">
                Causal ACI (window 336h, reveal lag 24h, γ=0.02) applied to Ridge, GBR, Ensemble &amp; Ensemble+EWMA across PVDAQ 2107 &amp; 9068 · Symmetric safety guard ON · Holm-8 adjusted.
              </p>
            </div>
            <span class="badge ${(p8bBench.modelsClearingBothGates || []).length ? 'badge-ok' : 'badge-warn'}">
              ${(p8bBench.modelsClearingBothGates || []).length ? `Gate Passed: ${escapeHtml(p8bBench.modelsClearingBothGates.join(', '))}` : 'No Model Auto-Promoted'}
            </span>
          </div>
          ${Object.values(p8bBench.sites).map((sd) => `
            <h3 style="margin:12px 0 8px;font-size:14px;">${escapeHtml(sd.siteId)} (wGBR=${sd.wGbr}, cal n=${sd.testHoursCalibration}h, dispatch ${sd.dispatch?.hours ?? 0}h)</h3>
            <div class="table-wrap" style="margin-bottom:8px;">
              <table>
                <thead>
                  <tr>
                    <th>Model</th>
                    <th class="num">RMSE / MAE</th>
                    <th class="num">Static PICP (Wink)</th>
                    <th class="num">ACI 24h PICP (Width / Wink)</th>
                    <th>ACI Verdict</th>
                    <th class="num">Guarded Net / Viol</th>
                    <th class="num">Δ vs Naive (Holm-8)</th>
                  </tr>
                </thead>
                <tbody>
                  ${Object.entries(sd.calibration || {}).map(([mid, cv]) => {
                    const st = cv.staticConformal;
                    const ac = cv.aci24hLag;
                    const ds = sd.dispatch?.strategies?.[mid];
                    const cp = (sd.dispatch?.comparisons || []).find((c) => c.strategyId === mid);
                    return `
                      <tr>
                        <td class="mono" style="font-size:11.5px;">${escapeHtml(mid)}</td>
                        <td class="num">${fmtNum(cv.rmseKw, 2)} / ${fmtNum(cv.maeKw, 2)}</td>
                        <td class="num">${fmtNum((st.daylightPicp || 0) * 100, 1)}% (${fmtNum(st.winklerScoreKw, 1)})</td>
                        <td class="num"><strong>${fmtNum((ac.daylightPicp || 0) * 100, 1)}%</strong> (${fmtNum(ac.meanWidthKw, 1)} / ${fmtNum(ac.winklerScoreKw, 1)})</td>
                        <td><span class="badge ${ac.meetsTargetWithin3pp ? 'badge-ok' : 'badge-warn'}">${escapeHtml(ac.meetsTargetWithin3pp ? 'CALIBRATED ±3pp' : ac.verdict)}</span></td>
                        <td class="num">${ds ? `$${fmtNum(ds.netValueUsd, 2)} / ${ds.violations}` : '—'}</td>
                        <td class="num">${cp ? `${cp.deltaVsNaiveUsd >= 0 ? '+' : ''}$${fmtNum(cp.deltaVsNaiveUsd, 2)} (${fmtNum(cp.globalHolm8AdjP, 4)}${cp.globalHolm8Sig05 ? '★' : ''})` : 'REF'}</td>
                      </tr>
                    `;
                  }).join('')}
                </tbody>
              </table>
            </div>
          `).join('')}
        </section>
      ` : ''}

      ${batch2?.trackC_unifiedDispatch?.blocks?.length ? `
        <section class="card">
          <div class="card-header">
            <div>
              <h2>Phase 10: Unified Forecast-to-Dispatch Benchmark (Ensemble + Local-Hour EWMA + Causal Skill-Gated)</h2>
              <p class="card-desc">
                4 site-season blocks (PVDAQ 2107 Autumn; PVDAQ 9068 Autumn, Winter, Spring) · Phase 7B Symmetric Import/Export Safety Guard ON ·
                Total violations: <strong>${batch2.trackC_unifiedDispatch.totalSafetyViolations}</strong> · Global Holm-${batch2.trackC_unifiedDispatch.globalHolmFamilySize} adjusted.
              </p>
            </div>
            <span class="badge ${(batch2.trackC_unifiedDispatch.modelsClearingBothGates || []).length ? 'badge-ok' : 'badge-warn'}">
              ${(batch2.trackC_unifiedDispatch.modelsClearingBothGates || []).length ? 'Gate Cleared' : 'Fallback Retained (autoPromoted: false)'}
            </span>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Block (Hours / Days)</th>
                  <th>Strategy</th>
                  <th class="num">Oracle ($)</th>
                  <th class="num">Net Value ($)</th>
                  <th class="num">Δ vs Naive ($)</th>
                  <th class="num">3d Boot CI95 ($)</th>
                  <th class="num">Viol</th>
                  <th class="num">Holm-${batch2.trackC_unifiedDispatch.globalHolmFamilySize} adjP</th>
                </tr>
              </thead>
              <tbody>
                ${batch2.trackC_unifiedDispatch.blocks.flatMap((b) =>
                  Object.entries(b.strategies || {}).map(([sid, st]) => {
                    const cp = (b.comparisons || []).find((c) => c.strategyId === sid);
                    return `
                      <tr>
                        <td class="mono" style="font-size:11.5px;">${escapeHtml(b.block)} (${b.hours}h / ${b.pairedDays}d)</td>
                        <td class="mono" style="font-size:11.5px;">${escapeHtml(sid)}</td>
                        <td class="num">$${fmtNum(b.oracleNetValueUsd, 2)}</td>
                        <td class="num"><strong>$${fmtNum(st.netValueUsd, 2)}</strong></td>
                        <td class="num">${cp ? `${cp.deltaVsNaiveUsd >= 0 ? '+' : ''}$${fmtNum(cp.deltaVsNaiveUsd, 2)}` : 'REF'}</td>
                        <td class="num">${cp?.boot3dCi95 ? `[${fmtNum(cp.boot3dCi95[0], 2)}, ${fmtNum(cp.boot3dCi95[1], 2)}]` : '—'}</td>
                        <td class="num"><span class="badge ${st.violations === 0 ? 'badge-ok' : 'badge-warn'}">${st.violations}</span></td>
                        <td class="num">${cp ? `${fmtNum(cp.globalHolm8AdjP, 4)}${cp.deltaVsNaiveUsd > 0 && cp.globalHolm8AdjP < 0.05 ? ' ★' : ''}` : 'REF'}</td>
                      </tr>
                    `;
                  })
                ).join('')}
              </tbody>
            </table>
          </div>
          <p style="margin:10px 0 0;font-size:12px;color:var(--text-muted);">
            <strong>Honest boundary:</strong> Operational fallback remains <code>${escapeHtml(batch2.operationalFallback || 'seasonal_naive_24h')}</code>. PVDAQ 9068 covers 2024-01 → 2025-04 (3 out-of-sample seasons; Summer 2024 lies in train/validation).
          </p>
        </section>
      ` : ''}
    `;

    root.querySelector('#fc-controls')?.addEventListener('submit', (e) => {
      e.preventDefault();
      state.forecastAssetId = root.querySelector('#fc-asset').value;
      trainRatio = Number(root.querySelector('#fc-ratio').value);
      lambda = Number(root.querySelector('#fc-lambda').value);
      loadAndDraw();
    });

    renderLineChart(root.querySelector('#fc-backtest-chart'), {
      labels: res.backtestSeries.map((r) => r.ts),
      unit: 'kW',
      height: 265,
      ariaLabel: `Synthetic demo oracle backtest for ${res.assetId}`,
      band: {
        name: 'Train-Residual Band (Unverified Coverage)',
        color: '#2563eb',
        lower: res.backtestSeries.map((r) => r.lowerKw),
        upper: res.backtestSeries.map((r) => r.upperKw),
      },
      series: [
        { name: 'Simulated Actual', color: '#0f172a', data: res.backtestSeries.map((r) => r.actualKw), width: 2 },
        { name: 'Ridge (Oracle Weather)', color: '#2563eb', data: res.backtestSeries.map((r) => r.ridgeKw), width: 1.9 },
        { name: 'Seasonal Naive (24h)', color: '#d97706', data: res.backtestSeries.map((r) => r.seasonalNaiveKw), dash: '5 4', width: 1.5 },
      ],
    });

    renderBarChart(root.querySelector('#fc-coef-chart'), {
      ariaLabel: 'Standardized Ridge regression feature weights',
      signed: true,
      items: res.featureCoefficients.map((c) => ({
        label: c.feature,
        value: c.standardizedWeight,
        color: c.standardizedWeight >= 0 ? '#0d9488' : '#d97706',
        display: `${c.standardizedWeight >= 0 ? '+' : ''}${fmtNum(c.standardizedWeight, 2)}`,
      })),
    });

    const fwdSeries = [
      { name: isActualNwp ? 'NWP-Driven Projection' : 'Climatology Projection', color: '#2563eb', data: res.forwardHorizon.map((r) => r.predictedKw), width: 2 },
    ];
    if (res.forwardHorizon.some((r) => r.physicsRefKw !== null)) {
      fwdSeries.push({ name: 'Physics Reference', color: '#0d9488', data: res.forwardHorizon.map((r) => r.physicsRefKw), dash: '5 4', width: 1.6 });
    }
    renderLineChart(root.querySelector('#fc-forward-chart'), {
      labels: res.forwardHorizon.map((r) => r.ts),
      unit: 'kW',
      height: 240,
      ariaLabel: `24-hour forward projection for ${res.assetId}`,
      band: {
        name: 'Train-Residual Band',
        color: '#2563eb',
        lower: res.forwardHorizon.map((r) => r.lowerKw),
        upper: res.forwardHorizon.map((r) => r.upperKw),
      },
      series: fwdSeries,
    });
  }

  await loadAndDraw();
}
