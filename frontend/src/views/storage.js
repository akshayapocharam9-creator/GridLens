import { api } from '../api.js';
import { renderLineChart } from '../charts.js';
import { escapeHtml, fmtCurrency, fmtNum } from '../utils.js';

export async function renderStorage(root) {
  let params = {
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

  async function runAndRender() {
    root.innerHTML = `<div class="loading-state">Running physically constrained battery dispatch simulation…</div>`;
    const sim = await api.simulateStorage(params);
    const sym = sim.config.currencySymbol;

    root.innerHTML = `
      <section class="card">
        <div class="card-header">
          <div>
            <h2>Battery BMS &amp; Renewable Distribution Optimizer</h2>
            <p class="card-desc">Compare Baseline (no storage) vs. Rule-Optimal Dispatch under SoC, C-rate, round-trip efficiency, and tariff constraints</p>
          </div>
        </div>
        <form id="sim-form" class="form-grid">
          <div class="field"><label for="sim-cap">Battery Capacity (kWh)</label><input id="sim-cap" type="number" min="10" max="2000" step="10" value="${params.batteryCapacityKwh}"></div>
          <div class="field"><label for="sim-kw">Max Charge/Discharge (kW)</label><input id="sim-kw" type="number" min="5" max="1000" step="5" value="${params.maxPowerKw}"></div>
          <div class="field"><label for="sim-min-soc">Reserve Floor SoC (%)</label><input id="sim-min-soc" type="number" min="5" max="45" value="${params.minSocPct}"></div>
          <div class="field"><label for="sim-rte">Round-Trip Efficiency (%)</label><input id="sim-rte" type="number" min="70" max="98" value="${params.roundTripEfficiencyPct}"></div>
          <div class="field"><label for="sim-peak">Peak-Shave Cap (kW)</label><input id="sim-peak" type="number" min="5" max="500" value="${params.peakShaveTargetKw}"></div>
          <div class="field">
            <label for="sim-tariff">Tariff Structure</label>
            <select id="sim-tariff">
              <option value="tou" ${params.tariffMode === 'tou' ? 'selected' : ''}>Time-of-Use (ToU)</option>
              <option value="flat" ${params.tariffMode === 'flat' ? 'selected' : ''}>Flat Rate</option>
            </select>
          </div>
          <div class="field">
            <label for="sim-win">Simulation Window</label>
            <select id="sim-win">
              <option value="72" ${params.windowHours === 72 ? 'selected' : ''}>Last 72h</option>
              <option value="168" ${params.windowHours === 168 ? 'selected' : ''}>Last 7 days</option>
              <option value="720" ${params.windowHours === 720 ? 'selected' : ''}>Last 30 days</option>
            </select>
          </div>
          <div class="checkbox-row">
            <input id="sim-offpeak" type="checkbox" ${params.enableOffPeakCharge ? 'checked' : ''}>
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

    root.querySelector('#sim-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      params = {
        ...params,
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

  await runAndRender();
}
