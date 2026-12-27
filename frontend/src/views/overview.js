import { api } from '../api.js';
import { renderLineChart } from '../charts.js';
import { state } from '../state.js';
import { escapeHtml, fmtCurrency, fmtNum, fmtTimeShort, provenanceLabel } from '../utils.js';

export async function renderOverview(root, { updateChrome }) {
  const data = await api.overview(state.windowHours);
  state.lastProvenance = data.dataProvenance;
  updateChrome(data);

  const k = data.kpis;
  const c = data.current;
  const soc = c.batterySocPct ?? 0;
  const socClass = soc <= 15 ? 'crit' : soc <= 25 ? 'warn' : 'ok';
  const openCrit = data.faults.openCritical;

  root.innerHTML = `
    ${openCrit > 0 ? `
      <div class="banner banner-crit" role="alert">
        <span><strong>${openCrit} critical fault(s)</strong> require operator attention (${data.faults.open} total open across fleet).</span>
        <a href="#faults" class="btn btn-sm btn-danger">Inspect Fault Queue</a>
      </div>
    ` : ''}

    <div class="banner banner-info">
      <span>
        <strong>Site:</strong> ${escapeHtml(data.site.name)} ·
        <strong>Window:</strong> ${data.window.hours}h (${data.window.intervals} hourly intervals) ·
        <strong>Data Completeness:</strong> ${fmtNum(data.dataQuality.completenessPct, 1)}% (${data.dataQuality.valid} valid, ${data.dataQuality.imputed} imputed, ${data.dataQuality.suspect} suspect)
      </span>
      <div class="inline-controls">
        <label for="ov-window" class="mono" style="font-size:12px;">Range</label>
        <select id="ov-window" style="width:auto;">
          <option value="24" ${state.windowHours === 24 ? 'selected' : ''}>Last 24h</option>
          <option value="72" ${state.windowHours === 72 ? 'selected' : ''}>Last 72h</option>
          <option value="168" ${state.windowHours === 168 ? 'selected' : ''}>Last 7 days</option>
          <option value="720" ${state.windowHours === 720 ? 'selected' : ''}>Last 30 days</option>
        </select>
      </div>
    </div>

    <section class="grid-kpi" aria-label="Key microgrid metrics">
      <div class="kpi-card solar">
        <div class="kpi-label">Solar Generation</div>
        <div class="kpi-value">${fmtNum(c.solarKw, 1)}<span class="kpi-unit">kW</span></div>
        <div class="kpi-foot">${fmtNum(k.totalSolarKwh, 0)} kWh window · ${data.capacity.solarKw} kW rated</div>
      </div>
      <div class="kpi-card wind">
        <div class="kpi-label">Wind Generation</div>
        <div class="kpi-value">${fmtNum(c.windKw, 1)}<span class="kpi-unit">kW</span></div>
        <div class="kpi-foot">${fmtNum(k.totalWindKwh, 0)} kWh window · ${data.capacity.windKw} kW rated</div>
      </div>
      <div class="kpi-card load">
        <div class="kpi-label">Site Load Demand</div>
        <div class="kpi-value">${fmtNum(c.loadKw, 1)}<span class="kpi-unit">kW</span></div>
        <div class="kpi-foot">Peak ${fmtNum(k.peakLoadKw, 1)} kW · Load factor ${fmtNum(k.loadFactorPct, 1)}%</div>
      </div>
      <div class="kpi-card battery ${socClass === 'crit' ? 'crit' : ''}">
        <div class="kpi-label">Battery Storage SoC</div>
        <div class="kpi-value">${c.batterySocPct !== null ? fmtNum(c.batterySocPct, 1) : '—'}<span class="kpi-unit">%</span></div>
        <div class="kpi-foot">${fmtNum(c.batteryKw, 1)} kW (${c.batteryKw >= 0 ? 'charging' : 'discharging'}) · ${fmtNum(c.batteryTempC, 1)} °C</div>
        <div class="progress-track" role="progressbar" aria-label="Battery state of charge" aria-valuenow="${Math.round(soc)}" aria-valuemin="0" aria-valuemax="100">
          <div class="progress-fill ${socClass}" style="width:${Math.max(0, Math.min(100, soc))}%"></div>
        </div>
      </div>
      <div class="kpi-card ok">
        <div class="kpi-label">Renewable Share</div>
        <div class="kpi-value">${fmtNum(k.renewableSharePct, 1)}<span class="kpi-unit">%</span></div>
        <div class="kpi-foot">${fmtNum(k.co2AvoidedKg, 0)} kg CO₂ avoided · ${fmtCurrency(k.estimatedGridCostSaved, k.currencySymbol)} saved</div>
      </div>
    </section>

    <section class="grid-2-1">
      <div class="card">
        <div class="card-header">
          <div>
            <h2>Renewable Generation vs. Load Balance</h2>
            <p class="card-desc">Hourly aggregated Solar PV, Wind, and Site Demand (${escapeHtml(provenanceLabel(data.dataProvenance))})</p>
          </div>
        </div>
        <div class="chart-box" id="ov-power-chart"></div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2>Battery SoC &amp; Grid Exchange</h2>
            <p class="card-desc">Continuous energy-conserving storage response</p>
          </div>
        </div>
        <div class="chart-box" id="ov-soc-chart"></div>
      </div>
    </section>

    <section class="card">
      <div class="card-header">
        <div>
          <h2>Fleet Asset Health &amp; Performance</h2>
          <p class="card-desc">Weather-adjusted Performance Ratio (PR) and Capacity Factor (CF) across monitored IoT assets</p>
        </div>
        <div class="inline-controls">
          <a href="#reliability" class="btn btn-secondary btn-sm">Reliability &amp; Shadow</a>
          <a href="#assets" class="btn btn-secondary btn-sm">Open Asset Telemetry</a>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Asset</th>
              <th>Type</th>
              <th>Status</th>
              <th class="num">Rated</th>
              <th class="num">Latest Power</th>
              <th class="num">Window Energy</th>
              <th class="num">CF (%)</th>
              <th class="num">PR (%)</th>
              <th class="num">Open Faults</th>
              <th>Updated</th>
            </tr>
          </thead>
          <tbody>
            ${data.assets.map((a) => `
              <tr>
                <td><strong>${escapeHtml(a.id)}</strong><br><span style="font-size:11.5px;color:var(--text-muted);">${escapeHtml(a.name)}</span></td>
                <td><span class="badge badge-${escapeHtml(a.type)}">${escapeHtml(a.type)}</span></td>
                <td><span class="badge badge-${escapeHtml(a.status)}">${escapeHtml(a.status)}</span></td>
                <td class="num">${fmtNum(a.ratedCapacityKw, 0)} kW${a.energyCapacityKwh ? ` / ${fmtNum(a.energyCapacityKwh, 0)} kWh` : ''}</td>
                <td class="num">${a.latest ? `${fmtNum(a.latest.power_kw, 2)} kW` : '—'}</td>
                <td class="num">${fmtNum(a.window.totalKwh, 1)} kWh</td>
                <td class="num">${a.window.capacityFactorPct !== null ? fmtNum(a.window.capacityFactorPct, 1) : '—'}</td>
                <td class="num">${a.window.performanceRatioPct !== null ? fmtNum(a.window.performanceRatioPct, 1) : '—'}</td>
                <td class="num">${a.openFaults}</td>
                <td>${a.latest ? escapeHtml(fmtTimeShort(a.latest.ts)) : '—'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </section>

    <section class="grid-3">
      <div class="card">
        <div class="card-header"><h2>Energy Balance Summary</h2></div>
        <ul class="note-list">
          <li>Total renewable generation: <strong>${fmtNum(k.totalGenerationKwh, 1)} kWh</strong></li>
          <li>Site consumption: <strong>${fmtNum(k.totalLoadKwh, 1)} kWh</strong></li>
          <li>Grid import required: <strong>${fmtNum(k.gridImportKwh, 1)} kWh</strong></li>
          <li>Surplus exported/curtailed: <strong>${fmtNum(k.gridExportOrCurtailmentKwh, 1)} kWh</strong></li>
        </ul>
      </div>
      <div class="card">
        <div class="card-header"><h2>Environmental Impact</h2></div>
        <ul class="note-list">
          <li>CO₂ avoided vs grid baseline: <strong>${fmtNum(k.co2AvoidedKg, 1)} kg</strong></li>
          <li>Emission factor used: <strong>${k.emissionFactorKgPerKwh} kg CO₂/kWh</strong></li>
          <li>Estimated energy bill offset: <strong>${fmtCurrency(k.estimatedGridCostSaved, k.currencySymbol)}</strong></li>
          <li>Source configurable under <a href="#settings">Settings</a>.</li>
        </ul>
      </div>
      <div class="card">
        <div class="card-header"><h2>Next Recommended Actions</h2></div>
        <ul class="note-list">
          <li>Review <a href="#faults">${data.faults.open} open fault(s)</a> detected by weather-adjusted diagnostics.</li>
          <li>Benchmark Solar &amp; Wind models on held-out test splits in <a href="#forecast">AI Forecasting</a>.</li>
          <li>Test peak-shaving &amp; ToU dispatch savings in <a href="#storage">Storage &amp; Dispatch</a>.</li>
        </ul>
      </div>
    </section>
  `;

  const winSelect = root.querySelector('#ov-window');
  winSelect?.addEventListener('change', (e) => {
    state.windowHours = Number(e.target.value) || 168;
    renderOverview(root, { updateChrome });
  });

  const labels = data.series.map((s) => s.ts);
  renderLineChart(root.querySelector('#ov-power-chart'), {
    labels,
    unit: 'kW',
    height: 260,
    ariaLabel: 'Hourly solar generation, wind generation, and site load demand',
    series: [
      { name: 'Site Load', color: '#334155', data: data.series.map((s) => s.loadKw), width: 2 },
      { name: 'Solar PV', color: '#d97706', data: data.series.map((s) => s.solarKw), fillOpacity: 0.14, width: 1.8 },
      { name: 'Wind', color: '#0d9488', data: data.series.map((s) => s.windKw), fillOpacity: 0.12, width: 1.8 },
    ],
  });

  renderLineChart(root.querySelector('#ov-soc-chart'), {
    labels,
    unit: '%',
    height: 260,
    ariaLabel: 'Hourly battery state of charge percentage',
    series: [
      { name: 'Battery SoC', color: '#2563eb', data: data.series.map((s) => s.batterySocPct), fillOpacity: 0.15, width: 2 },
    ],
  });
}
