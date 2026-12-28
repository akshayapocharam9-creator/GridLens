import { api } from '../api.js';
import { renderLineChart } from '../charts.js';
import { escapeHtml, fmtCurrency, fmtNum, fmtTimeShort } from '../utils.js';

export async function renderStorage(root) {
  let mode = 'simulate'; // 'simulate' | 'milp_rolling' | 'milp_oracle'
  let simParams = {
    windowHours: 168,
    batteryCapacityKwh: 120,
    maxPowerKw: 40,
    minSocPct: 15,
    maxSocPct: 95,
    roundTripEfficiencyPct: 90,
    tariffMode: 'tou',
    enableOffPeakCharge: true,
    peakShaveTargetKw: 42,
    capexPerKwh: 26000,
  };
  let optParams = {
    windowHours: 72,
    horizonHours: 24,
    batteryCapacityKwh: 120,
    maxPowerKw: 40,
    minSocPct: 15,
    maxSocPct: 95,
    initialSocPct: 55,
    terminalSocTargetPct: 55,
    roundTripEfficiencyPct: 90,
    tariffMode: 'tou',
    exportTariffPerKwh: 0,
    degradationCostPerKwh: 1.0,
    curtailmentPenaltyPerKwh: 0.5,
    reserveEnergyKwh: 0,
    maxGridImportKw: '',
    maxGridExportKw: '',
    enableSymmetricSafetyGuard: false,
  };
  let cachedOpt = null;
  let cachedOptKey = null;

  function renderModeTabs() {
    return `
      <div class="inline-controls" role="tablist" aria-label="Battery dispatch optimization mode">
        <button type="button" role="tab" aria-selected="${mode === 'simulate'}" data-mode="simulate" class="btn ${mode === 'simulate' ? 'btn-primary' : 'btn-secondary'}">Rule-Based Simulation</button>
        <button type="button" role="tab" aria-selected="${mode === 'milp_rolling'}" data-mode="milp_rolling" class="btn ${mode === 'milp_rolling' ? 'btn-primary' : 'btn-secondary'}">Forecast-Aware Rolling MILP</button>
        <button type="button" role="tab" aria-selected="${mode === 'milp_oracle'}" data-mode="milp_oracle" class="btn ${mode === 'milp_oracle' ? 'btn-primary' : 'btn-secondary'}">Perfect-Foresight Oracle</button>
      </div>
    `;
  }

  function bindModeTabs() {
    root.querySelectorAll('[data-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.getAttribute('data-mode');
        if (next === mode) return;
        mode = next;
        runAndRender();
      });
    });
  }

  async function renderSimulateView() {
    root.innerHTML = `<div class="loading-state">Running physically constrained battery dispatch simulation…</div>`;
    const sim = await api.simulateStorage(simParams);
    const sym = sim.config.currencySymbol;

    root.innerHTML = `
      <section class="card">
        <div class="card-header">
          <div>
            <h2>Battery BMS &amp; Renewable Distribution Optimizer</h2>
            <p class="card-desc">Compare Baseline (no storage) vs. Rule-Optimal Dispatch, Causal Rolling MILP, or Perfect-Foresight Oracle Diagnostic</p>
          </div>
          ${renderModeTabs()}
        </div>
        <div class="banner banner-info" style="margin-bottom:12px;">
          <span>
            <span class="badge badge-neutral" style="margin-right:6px;">Rule-Based Simulation</span>
            Hindsight heuristic dispatch over historical simulated telemetry. Switch tabs above to run the <strong>HiGHS WASM 24h Rolling MILP</strong> optimizer. No physical battery control is performed.
          </span>
        </div>
        <form id="sim-form" class="form-grid">
          <div class="field"><label for="sim-cap">Battery Capacity (kWh)</label><input id="sim-cap" type="number" min="10" max="2000" step="10" value="${simParams.batteryCapacityKwh}"></div>
          <div class="field"><label for="sim-kw">Max Charge/Discharge (kW)</label><input id="sim-kw" type="number" min="5" max="1000" step="5" value="${simParams.maxPowerKw}"></div>
          <div class="field"><label for="sim-min-soc">Reserve Floor SoC (%)</label><input id="sim-min-soc" type="number" min="5" max="45" value="${simParams.minSocPct}"></div>
          <div class="field"><label for="sim-rte">Round-Trip Efficiency (%)</label><input id="sim-rte" type="number" min="70" max="98" value="${simParams.roundTripEfficiencyPct}"></div>
          <div class="field"><label for="sim-peak">Peak-Shave Cap (kW)</label><input id="sim-peak" type="number" min="5" max="500" value="${simParams.peakShaveTargetKw}"></div>
          <div class="field">
            <label for="sim-tariff">Tariff Structure</label>
            <select id="sim-tariff">
              <option value="tou" ${simParams.tariffMode === 'tou' ? 'selected' : ''}>Time-of-Use (ToU)</option>
              <option value="flat" ${simParams.tariffMode === 'flat' ? 'selected' : ''}>Flat Rate</option>
            </select>
          </div>
          <div class="field">
            <label for="sim-win">Simulation Window</label>
            <select id="sim-win">
              <option value="72" ${simParams.windowHours === 72 ? 'selected' : ''}>Last 72h</option>
              <option value="168" ${simParams.windowHours === 168 ? 'selected' : ''}>Last 7 days</option>
              <option value="720" ${simParams.windowHours === 720 ? 'selected' : ''}>Last 30 days</option>
            </select>
          </div>
          <div class="checkbox-row">
            <input id="sim-offpeak" type="checkbox" ${simParams.enableOffPeakCharge ? 'checked' : ''}>
            <label for="sim-offpeak">Pre-charge off-peak</label>
          </div>
          <div class="field" style="justify-content:flex-end;">
            <button type="submit" class="btn btn-primary">Run Dispatch Simulation</button>
          </div>
        </form>
      </section>

      <section class="grid-kpi">
        <div class="kpi-card ok">
          <div class="kpi-label">Peak Demand Shaved</div>
          <div class="kpi-value">${fmtNum(sim.impact.peakReductionKw, 1)}<span class="kpi-unit">kW</span></div>
          <div class="kpi-foot">${fmtNum(sim.baseline.peakGridKw, 1)} → ${fmtNum(sim.optimized.peakGridKw, 1)} kW</div>
        </div>
        <div class="kpi-card wind">
          <div class="kpi-label">Curtailment Avoided</div>
          <div class="kpi-value">${fmtNum(sim.impact.curtailmentAvoidedKwh, 1)}<span class="kpi-unit">kWh</span></div>
          <div class="kpi-foot">Surplus absorbed into storage</div>
        </div>
        <div class="kpi-card battery">
          <div class="kpi-label">Annualized Savings</div>
          <div class="kpi-value">${fmtCurrency(sim.impact.annualizedCostSavings, sym)}</div>
          <div class="kpi-foot">Simple payback: ${sim.impact.simplePaybackYears !== null ? `${sim.impact.simplePaybackYears} yrs` : 'N/A'}</div>
        </div>
        <div class="kpi-card solar">
          <div class="kpi-label">Battery Utilization</div>
          <div class="kpi-value">${fmtNum(sim.optimized.equivalentFullCycles, 2)}<span class="kpi-unit">EFC</span></div>
          <div class="kpi-foot">Loss: ${fmtNum(sim.optimized.conversionLossesKwh, 1)} kWh · +${fmtNum(sim.impact.co2AvoidedAdditionalKg, 1)} kg CO₂ saved</div>
        </div>
      </section>

      <section class="grid-2-1">
        <div class="card">
          <div class="card-header">
            <div>
              <h2>Grid Import: Baseline vs. Optimized Storage Dispatch</h2>
              <p class="card-desc">Reduced peak demand lowers both ToU energy spend and monthly demand charges</p>
            </div>
          </div>
          <div class="chart-box" id="sim-grid-chart"></div>
        </div>
        <div class="card">
          <div class="card-header"><h2>Battery SoC Trajectory</h2></div>
          <div class="chart-box" id="sim-soc-chart"></div>
        </div>
      </section>

      <section class="grid-2">
        <div class="card">
          <div class="card-header"><h2>Before vs. After Dispatch Breakdown (${sim.config.windowHours}h)</h2></div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Metric</th><th class="num">No Storage</th><th class="num">Optimized BESS</th><th class="num">Delta</th></tr></thead>
              <tbody>
                <tr><td>Grid Import (kWh)</td><td class="num">${fmtNum(sim.baseline.gridImportKwh, 1)}</td><td class="num">${fmtNum(sim.optimized.gridImportKwh, 1)}</td><td class="num">${fmtNum(-sim.impact.gridImportReductionKwh, 1)}</td></tr>
                <tr><td>Surplus / Export (kWh)</td><td class="num">${fmtNum(sim.baseline.curtailmentOrExportKwh, 1)}</td><td class="num">${fmtNum(sim.optimized.curtailmentOrExportKwh, 1)}</td><td class="num">${fmtNum(-sim.impact.curtailmentAvoidedKwh, 1)}</td></tr>
                <tr><td>Peak Grid Demand (kW)</td><td class="num">${fmtNum(sim.baseline.peakGridKw, 2)}</td><td class="num">${fmtNum(sim.optimized.peakGridKw, 2)}</td><td class="num">${fmtNum(-sim.impact.peakReductionKw, 2)}</td></tr>
                <tr><td>Total Estimated Cost</td><td class="num">${fmtCurrency(sim.baseline.totalCost, sym)}</td><td class="num">${fmtCurrency(sim.optimized.totalCost, sym)}</td><td class="num">${fmtCurrency(-sim.impact.costSavedWindow, sym)}</td></tr>
                <tr><td>Battery Throughput (kWh)</td><td class="num">0.0</td><td class="num">${fmtNum(sim.optimized.batteryThroughputKwh, 1)}</td><td class="num">—</td></tr>
              </tbody>
            </table>
          </div>
        </div>
        <div class="card">
          <div class="card-header"><h2>Modeling Assumptions &amp; Limitations</h2></div>
          <ul class="note-list">
            ${sim.assumptions.map((a) => `<li>${escapeHtml(a)}</li>`).join('')}
          </ul>
        </div>
      </section>
    `;

    bindModeTabs();
    root.querySelector('#sim-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      simParams = {
        ...simParams,
        batteryCapacityKwh: Number(root.querySelector('#sim-cap').value),
        maxPowerKw: Number(root.querySelector('#sim-kw').value),
        minSocPct: Number(root.querySelector('#sim-min-soc').value),
        roundTripEfficiencyPct: Number(root.querySelector('#sim-rte').value),
        peakShaveTargetKw: Number(root.querySelector('#sim-peak').value),
        tariffMode: root.querySelector('#sim-tariff').value,
        windowHours: Number(root.querySelector('#sim-win').value),
        enableOffPeakCharge: root.querySelector('#sim-offpeak').checked,
      };
      runAndRender();
    });

    const labels = sim.timeline.map((t) => t.ts);
    renderLineChart(root.querySelector('#sim-grid-chart'), {
      labels,
      unit: 'kW',
      height: 255,
      ariaLabel: 'Grid import baseline versus battery-optimized dispatch',
      series: [
        { name: 'Baseline Grid Import', color: '#94a3b8', data: sim.timeline.map((t) => t.baselineGridKw), dash: '5 4', width: 1.7 },
        { name: 'Optimized Grid Import', color: '#1d4ed8', data: sim.timeline.map((t) => t.optimizedGridKw), fillOpacity: 0.12, width: 2 },
        { name: 'Renewable Gen', color: '#0d9488', data: sim.timeline.map((t) => t.renewableKw), width: 1.4 },
      ],
    });

    renderLineChart(root.querySelector('#sim-soc-chart'), {
      labels,
      unit: '%',
      height: 255,
      ariaLabel: 'Simulated battery state of charge curve',
      series: [
        { name: 'Simulated SoC', color: '#2563eb', data: sim.timeline.map((t) => t.socPct), fillOpacity: 0.15, width: 2 },
      ],
    });
  }

  async function renderMilpView() {
    const isOracle = mode === 'milp_oracle';
    const key = JSON.stringify(optParams);
    if (!cachedOpt || cachedOptKey !== key) {
      root.innerHTML = `<div class="loading-state">Solving 24h rolling-horizon MILP via HiGHS WASM…</div>`;
      const payload = {
        ...optParams,
        maxGridImportKw: optParams.maxGridImportKw === '' ? null : Number(optParams.maxGridImportKw),
        maxGridExportKw: optParams.maxGridExportKw === '' ? null : Number(optParams.maxGridExportKw),
      };
      cachedOpt = await api.optimizeStorage(payload);
      cachedOptKey = key;
    }

    const opt = cachedOpt;
    const sym = opt.config.currencySymbol;
    const active = isOracle ? opt.perfectForesightOracle : opt.rollingForecastMilp;
    const series = isOracle ? (active.schedule || []) : (active.timeline || []);
    const baseline = opt.baselineNoStorage;
    const costs = active.costs || {};
    const term = active.terminal || {};
    const totals = active.totals || {};

    const validOk = isOracle
      ? Boolean(active.validation?.valid)
      : (active.validationViolations === 0 && active.solverFailures === 0 && active.realizedLimitsRespected !== false);
    const valSummary = isOracle
      ? `Power err ${active.validation?.maxPowerBalanceErrorKw ?? '—'} kW · Energy err ${active.validation?.maxEnergyBalanceErrorKwh ?? '—'} kWh · Sim batt ${active.validation?.maxSimultaneousKw ?? '—'} kW · Sim grid ${active.validation?.maxSimultaneousGridKw ?? '—'} kW`
      : `Solver failures: ${active.solverFailures} · Plan violations: ${active.validationViolations} · Realized grid breaches: ${active.realizedGridViolationCount ?? 0} · Mean solve: ${active.meanSolveMsPerStep} ms/step`;

    const demandContrib = isOracle ? costs.demandChargeComponent : costs.demandChargeCost;
    const previewRows = series.slice(-24);

    root.innerHTML = `
      <section class="card">
        <div class="card-header">
          <div>
            <h2>${isOracle ? 'Perfect-Foresight MILP Diagnostic' : 'Forecast-Aware Rolling-Horizon MILP Optimizer'}</h2>
            <p class="card-desc">
              Solver: <code>${escapeHtml(opt.solver)}</code> · Binary battery &amp; grid mutual exclusion · Offline WASM execution (zero physical hardware control)
            </p>
          </div>
          ${renderModeTabs()}
        </div>

        <div class="banner ${isOracle ? 'banner-warn' : (active.weatherContext?.forecastMode === 'partial_causal_nwp_with_fallback' ? 'banner-warn' : 'banner-info')}" style="margin-bottom:12px;">
          <span>
            <span class="badge ${isOracle ? 'badge-warn' : (active.weatherContext?.forecastMode === 'full_causal_nwp' ? 'badge-ok' : (active.weatherContext?.forecastMode === 'partial_causal_nwp_with_fallback' ? 'badge-warn' : 'badge-neutral'))}" style="margin-right:6px;">
              ${isOracle
                ? 'Oracle Diagnostic — NOT Operational'
                : (active.weatherContext?.forecastMode === 'full_causal_nwp'
                  ? `Full Causal NWP (${escapeHtml((active.weatherContext.models || []).join(', '))})`
                  : (active.weatherContext?.forecastMode === 'partial_causal_nwp_with_fallback'
                    ? `Partial Causal NWP + Fallback (${active.weatherContext.nwpCoveragePct}%)`
                    : (active.weatherContext?.forecastMode === 'no_valid_forecast'
                      ? 'No Valid Forecast'
                      : 'Causal Seasonal-Naive Fallback')))}
            </span>
            ${isOracle
              ? 'Uses future realized renewable generation and site load unavailable at decision time. Displayed strictly as a theoretical lower-cost upper bound.'
              : (() => {
                  const wc = active.weatherContext || {};
                  const models = (wc.models || []).join(', ') || 'none';
                  const rejectInfo = (wc.rejectedStaleCount || wc.rejectedCoordMismatchCount)
                    ? ` · Rejected: ${wc.rejectedStaleCount || 0} stale, ${wc.rejectedCoordMismatchCount || 0} coord-mismatch`
                    : '';
                  if (wc.forecastMode === 'full_causal_nwp') {
                    return `Site <code>${escapeHtml(wc.siteId)}</code>: ${wc.nwpCoveredHours}/${wc.totalHorizonHours} horizon-hours covered by fresh causal NWP (models: <code>${escapeHtml(models)}</code>, coord check: <code>${escapeHtml(wc.coordValidationStatus)}</code>, max age ${wc.maxForecastAgeHours}h) + naive load forecast. Simulation only — no physical battery control.`;
                  }
                  if (wc.forecastMode === 'partial_causal_nwp_with_fallback') {
                    return `Site <code>${escapeHtml(wc.siteId)}</code>: <strong>partial</strong> NWP coverage (${wc.nwpCoveredHours}/${wc.totalHorizonHours} hrs = ${wc.nwpCoveragePct}%; ${wc.fallbackHours} hrs fell back to causal 24h seasonal-naive${rejectInfo}). Models: <code>${escapeHtml(models)}</code>. Simulation only — no physical battery control.`;
                  }
                  return `Site <code>${escapeHtml(wc.siteId || 'default_site')}</code>: ${wc.fallbackHours ?? 0}/${wc.totalHorizonHours ?? 0} horizon-hours using causal 24h seasonal-naive fallback (NOT live NWP${rejectInfo}, coord status: <code>${escapeHtml(wc.coordValidationStatus || 'no_nwp_rows')}</code>). Simulation only — no physical battery control.`;
                })()}
          </span>
        </div>

        <form id="opt-form" class="form-grid">
          <div class="field"><label for="opt-cap">Battery Capacity (kWh)</label><input id="opt-cap" type="number" min="10" max="2000" step="10" value="${optParams.batteryCapacityKwh}"></div>
          <div class="field"><label for="opt-kw">Max Power (kW)</label><input id="opt-kw" type="number" min="5" max="1000" step="5" value="${optParams.maxPowerKw}"></div>
          <div class="field"><label for="opt-init">Initial SoC (%)</label><input id="opt-init" type="number" min="15" max="95" value="${optParams.initialSocPct}"></div>
          <div class="field"><label for="opt-term">Terminal Target SoC (%)</label><input id="opt-term" type="number" min="15" max="95" value="${optParams.terminalSocTargetPct}"></div>
          <div class="field"><label for="opt-deg">Degradation (₹/kWh)</label><input id="opt-deg" type="number" min="0" max="50" step="0.5" value="${optParams.degradationCostPerKwh}"></div>
          <div class="field"><label for="opt-curt">Curtail Penalty (₹/kWh)</label><input id="opt-curt" type="number" min="0" max="50" step="0.5" value="${optParams.curtailmentPenaltyPerKwh}"></div>
          <div class="field"><label for="opt-exp">Export Tariff (₹/kWh)</label><input id="opt-exp" type="number" min="0" max="50" step="0.5" value="${optParams.exportTariffPerKwh}"></div>
          <div class="field"><label for="opt-res">Reserve Buffer (kWh)</label><input id="opt-res" type="number" min="0" max="400" step="2" value="${optParams.reserveEnergyKwh}"></div>
          <div class="field">
            <label for="opt-win">Evaluation Window</label>
            <select id="opt-win">
              <option value="48" ${optParams.windowHours === 48 ? 'selected' : ''}>Last 48h</option>
              <option value="72" ${optParams.windowHours === 72 ? 'selected' : ''}>Last 72h</option>
              <option value="168" ${optParams.windowHours === 168 ? 'selected' : ''}>Last 7 days</option>
            </select>
          </div>
          <div class="field"><label for="opt-imp-cap">Max Grid Import (kW)</label><input id="opt-imp-cap" type="number" min="10" max="5000" step="10" placeholder="Unlimited" value="${escapeHtml(String(optParams.maxGridImportKw ?? ''))}"></div>
          <div class="field"><label for="opt-exp-cap">Max Grid Export (kW)</label><input id="opt-exp-cap" type="number" min="0" max="5000" step="10" placeholder="Unlimited" value="${escapeHtml(String(optParams.maxGridExportKw ?? ''))}"></div>
          <div class="checkbox-row">
            <input id="opt-safety-guard" type="checkbox" ${optParams.enableSymmetricSafetyGuard ? 'checked' : ''}>
            <label for="opt-safety-guard">Symmetric Import/Export Safety Guard (Phase 7B)</label>
          </div>
          <div class="field" style="justify-content:flex-end;">
            <button type="submit" class="btn btn-primary">Solve MILP Optimization</button>
          </div>
        </form>
      </section>

      <section class="grid-kpi">
        <div class="kpi-card ok">
          <div class="kpi-label">Total Operating Cost</div>
          <div class="kpi-value">${fmtCurrency(costs.totalOperatingCost, sym)}</div>
          <div class="kpi-foot">vs Baseline ${fmtCurrency(baseline.totalOperatingCost, sym)} (Δ ${fmtCurrency(-(active.costSavedVsBaseline ?? 0), sym)})</div>
        </div>
        <div class="kpi-card battery">
          <div class="kpi-label">Peak Grid Import</div>
          <div class="kpi-value">${fmtNum(active.peakGridKw, 2)}<span class="kpi-unit">kW</span></div>
          <div class="kpi-foot">Baseline: ${fmtNum(baseline.peakGridKw, 2)} kW · Demand: ${fmtCurrency(demandContrib, sym)}</div>
        </div>
        <div class="kpi-card solar">
          <div class="kpi-label">Terminal SoC</div>
          <div class="kpi-value">${fmtNum(term.endSocPct, 1)}<span class="kpi-unit">%</span></div>
          <div class="kpi-foot">Target: ${fmtNum(term.targetSocPct, 1)}% · ${term.targetMet ? 'Met' : `Unmet ${fmtNum(term.unmetTargetKwh, 2)} kWh`}</div>
        </div>
        <div class="kpi-card ${validOk ? 'ok' : 'crit'}">
          <div class="kpi-label">Independent Validation</div>
          <div class="kpi-value" style="font-size:18px;">${validOk ? 'VALID' : 'VIOLATION'}</div>
          <div class="kpi-foot">${escapeHtml(term.constraintMode || 'rolling')} · EFC ${fmtNum(totals.equivalentFullCycles, 2)}</div>
        </div>
      </section>

      <div class="banner ${validOk ? 'banner-ok' : 'banner-warn'}">
        <span><strong>Physics &amp; Solver Check:</strong> ${escapeHtml(valSummary)}</span>
      </div>

      ${!isOracle && active.safetyGuard?.enabled ? `
        <section class="card">
          <div class="card-header">
            <div>
              <h2>Phase 7B Symmetric Import/Export Safety Guard</h2>
              <p class="card-desc">Causal closed-loop enforcement of grid import cap, grid export cap, and BMS power/SoC limits (zero future leakage)</p>
            </div>
            <span class="badge ${active.safetyGuard.guardedViolations === 0 ? 'badge-ok' : 'badge-warn'}">
              ${active.safetyGuard.guardedViolations === 0 ? '0 Guarded Violations' : `${active.safetyGuard.guardedViolations} Unmitigated`}
            </span>
          </div>
          <div class="grid-kpi">
            <div class="kpi-card">
              <div class="kpi-label">Unguarded → Guarded Violations</div>
              <div class="kpi-value">${active.safetyGuard.unguardedViolations} → ${active.safetyGuard.guardedViolations}</div>
              <div class="kpi-foot">Export: ${active.safetyGuard.guardedExportViolations} · Import: ${active.safetyGuard.guardedImportViolations}</div>
            </div>
            <div class="kpi-card solar">
              <div class="kpi-label">Discharge / Charge Clipped</div>
              <div class="kpi-value">${fmtNum(active.safetyGuard.clippedDischargeKwh, 1)} / ${fmtNum(active.safetyGuard.clippedChargeKwh, 1)}<span class="kpi-unit">kWh</span></div>
              <div class="kpi-foot">Headroom clamping before curtailment</div>
            </div>
            <div class="kpi-card battery">
              <div class="kpi-label">Absorbed Excess / Em. Dis.</div>
              <div class="kpi-value">${fmtNum(active.safetyGuard.absorbedExcessKwh, 1)} / ${fmtNum(active.safetyGuard.emergencyDischargeKwh, 1)}<span class="kpi-unit">kWh</span></div>
              <div class="kpi-foot">Bounded BMS corrective recourse</div>
            </div>
            <div class="kpi-card ${active.safetyGuard.curtailedKwh === 0 && active.safetyGuard.unmitigatedImportExcessKwh === 0 ? 'ok' : 'crit'}">
              <div class="kpi-label">Curtailed / Unmitigated Imp.</div>
              <div class="kpi-value">${fmtNum(active.safetyGuard.curtailedKwh, 1)} / ${fmtNum(active.safetyGuard.unmitigatedImportExcessKwh, 1)}<span class="kpi-unit">kWh</span></div>
              <div class="kpi-foot">Honest physical excess reporting</div>
            </div>
          </div>
        </section>
      ` : ''}

      <section class="grid-2-1">
        <div class="card">
          <div class="card-header"><h2>Grid Import / Export &amp; Generation Trajectory</h2></div>
          <div class="chart-box" id="opt-grid-chart"></div>
        </div>
        <div class="card">
          <div class="card-header"><h2>Battery SoC Trajectory</h2></div>
          <div class="chart-box" id="opt-soc-chart"></div>
        </div>
      </section>

      <section class="grid-2">
        <div class="card">
          <div class="card-header"><h2>Economic &amp; Energy Cost Breakdown (${opt.config.windowHours}h)</h2></div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Component</th><th class="num">Amount</th></tr></thead>
              <tbody>
                <tr><td>Grid Import Energy Cost</td><td class="num">${fmtCurrency(costs.importEnergyCost, sym)}</td></tr>
                <tr><td>Export Revenue</td><td class="num">${fmtCurrency(-(costs.exportRevenue ?? 0), sym)}</td></tr>
                <tr><td>Battery Degradation Cost</td><td class="num">${fmtCurrency(costs.degradationCost, sym)}</td></tr>
                <tr><td>Curtailment Penalty Cost (${fmtNum(totals.curtailmentKwh, 1)} kWh)</td><td class="num">${fmtCurrency(costs.curtailmentPenaltyCost, sym)}</td></tr>
                <tr><td>Demand Charge Contribution</td><td class="num">${fmtCurrency(demandContrib, sym)}</td></tr>
                ${isOracle && costs.terminalSlackPenaltyCost > 0 ? `<tr><td>Terminal Slack Penalty (non-monetary)</td><td class="num">${fmtCurrency(costs.terminalSlackPenaltyCost, sym)}</td></tr>` : ''}
                <tr><td><strong>Total Operating Cost</strong></td><td class="num"><strong>${fmtCurrency(costs.totalOperatingCost, sym)}</strong></td></tr>
                ${isOracle ? `<tr><td>Solver Objective (reconciled)</td><td class="num">${fmtCurrency(active.objectiveValue, sym)} (err ${active.objectiveDiscrepancy})</td></tr>` : ''}
                <tr><td>Grid Import / Export (kWh)</td><td class="num">${fmtNum(totals.gridImportKwh, 1)} / ${fmtNum(totals.gridExportKwh, 1)}</td></tr>
                <tr><td>Battery Throughput (kWh)</td><td class="num">${fmtNum(totals.batteryThroughputKwh, 1)} (${fmtNum(totals.equivalentFullCycles, 2)} EFC)</td></tr>
              </tbody>
            </table>
          </div>
        </div>
        <div class="card">
          <div class="card-header"><h2>Forecast Assumptions &amp; Limitations</h2></div>
          <div class="banner banner-info" style="margin-bottom:10px;">
            <span>
              <span class="badge badge-neutral" style="margin-right:6px;">Fallback: seasonal_naive_24h</span>
              Experimental Phase 8–10 ensembles remain in advisory shadow mode (see <strong>AI Forecasting</strong> &amp; <strong>Reliability &amp; Shadow</strong>). The Phase 7B Symmetric Import/Export Safety Guard is opt-in above.
            </span>
          </div>
          <ul class="note-list">
            ${opt.economicAssumptions.map((a) => `<li>${escapeHtml(a)}</li>`).join('')}
            <li>Operational MILP currently uses a causal 24h seasonal-naive forecast from past telemetry (not live NWP integration).</li>
            <li>Simulation-only decision support: GridLens does not actuate physical battery inverters or BMS hardware.</li>
          </ul>
        </div>
      </section>

      <section class="card">
        <div class="card-header">
          <h2>Hourly Dispatch Schedule (Last 24 Hours)</h2>
          <p class="card-desc">Positive charge stores power; discharge supplies site load; curtailment spills excess renewables</p>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time (UTC)</th>
                <th class="num">Gen (kW)</th>
                <th class="num">Load (kW)</th>
                <th class="num">Charge (kW)</th>
                <th class="num">Discharge (kW)</th>
                <th class="num">Grid Imp (kW)</th>
                <th class="num">Grid Exp (kW)</th>
                <th class="num">Curtail (kW)</th>
                <th class="num">SoC (%)</th>
              </tr>
            </thead>
            <tbody>
              ${previewRows.map((r) => {
                const chg = isOracle ? r.chargeKw : Math.max(0, r.batteryKw);
                const dis = isOracle ? r.dischargeKw : Math.max(0, -r.batteryKw);
                return `
                  <tr>
                    <td class="mono">${escapeHtml(fmtTimeShort(r.ts))}</td>
                    <td class="num">${fmtNum(r.genKw, 2)}</td>
                    <td class="num">${fmtNum(r.loadKw, 2)}</td>
                    <td class="num">${fmtNum(chg, 2)}</td>
                    <td class="num">${fmtNum(dis, 2)}</td>
                    <td class="num">${fmtNum(r.gridImportKw, 2)}</td>
                    <td class="num">${fmtNum(r.gridExportKw, 2)}</td>
                    <td class="num">${fmtNum(r.curtailmentKw, 2)}</td>
                    <td class="num">${fmtNum(r.socPct, 1)}%</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </section>
    `;

    bindModeTabs();
    root.querySelector('#opt-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      optParams = {
        ...optParams,
        batteryCapacityKwh: Number(root.querySelector('#opt-cap').value),
        maxPowerKw: Number(root.querySelector('#opt-kw').value),
        initialSocPct: Number(root.querySelector('#opt-init').value),
        terminalSocTargetPct: Number(root.querySelector('#opt-term').value),
        degradationCostPerKwh: Number(root.querySelector('#opt-deg').value),
        curtailmentPenaltyPerKwh: Number(root.querySelector('#opt-curt').value),
        exportTariffPerKwh: Number(root.querySelector('#opt-exp').value),
        reserveEnergyKwh: Number(root.querySelector('#opt-res').value),
        windowHours: Number(root.querySelector('#opt-win').value),
        maxGridImportKw: root.querySelector('#opt-imp-cap').value.trim(),
        maxGridExportKw: root.querySelector('#opt-exp-cap').value.trim(),
        enableSymmetricSafetyGuard: root.querySelector('#opt-safety-guard').checked,
      };
      cachedOpt = null;
      runAndRender();
    });

    const labels = series.map((t) => t.ts);
    renderLineChart(root.querySelector('#opt-grid-chart'), {
      labels,
      unit: 'kW',
      height: 255,
      ariaLabel: 'MILP grid import and export trajectory',
      series: [
        { name: 'Grid Import', color: '#1d4ed8', data: series.map((t) => t.gridImportKw), fillOpacity: 0.12, width: 2 },
        { name: 'Grid Export', color: '#d97706', data: series.map((t) => t.gridExportKw), dash: '4 3', width: 1.5 },
        { name: 'Renewable Gen', color: '#0d9488', data: series.map((t) => t.genKw), width: 1.4 },
      ],
    });

    renderLineChart(root.querySelector('#opt-soc-chart'), {
      labels,
      unit: '%',
      height: 255,
      ariaLabel: 'MILP battery state of charge curve',
      series: [
        { name: 'MILP SoC', color: '#2563eb', data: series.map((t) => t.socPct), fillOpacity: 0.15, width: 2 },
      ],
    });
  }

  async function runAndRender() {
    try {
      if (mode === 'simulate') {
        await renderSimulateView();
      } else {
        await renderMilpView();
      }
    } catch (err) {
      root.innerHTML = `<section class="card"><div class="banner banner-warn"><span><strong>Optimization error:</strong> ${escapeHtml(err.message)}</span></div><div style="margin-top:12px;">${renderModeTabs()}</div></section>`;
      bindModeTabs();
    }
  }

  await runAndRender();
}
