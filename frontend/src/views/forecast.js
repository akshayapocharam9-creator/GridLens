import { api } from '../api.js';
import { renderBarChart, renderLineChart } from '../charts.js';
import { state } from '../state.js';
import { escapeHtml, fmtNum } from '../utils.js';

export async function renderForecast(root) {
  const { assets } = await api.assets();
  const forecastable = assets.filter((a) => a.type !== 'battery');
  if (!forecastable.some((a) => a.id === state.forecastAssetId) && forecastable.length) {
    state.forecastAssetId = forecastable[0].id;
  }

  let trainRatio = 0.75;
  let lambda = 1.5;

  async function loadAndDraw() {
    root.innerHTML = `<div class="loading-state">Training &amp; evaluating forecasting models on strict chronological split…</div>`;
    const res = await api.forecast({ assetId: state.forecastAssetId, trainRatio, lambda });
    const bm = res.bestModel;

    root.innerHTML = `
      <section class="card">
        <div class="card-header">
          <div>
            <h2>AI Generation &amp; Load Forecasting Workbench</h2>
            <p class="card-desc">Strict chronological train/test split (no shuffling, scaler fit solely on train) comparing Supervised Ridge Regression against naïve baselines</p>
          </div>
          <span class="badge ${res.weatherContext.source === 'live_weather_open_meteo' ? 'badge-ok' : 'badge-warn'}">
            Weather: ${res.weatherContext.source === 'live_weather_open_meteo' ? 'Open-Meteo Live' : 'Offline Climatology'}
          </span>
        </div>
        <form id="fc-controls" class="form-grid">
          <div class="field">
            <label for="fc-asset">Target Asset</label>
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
            <button type="submit" class="btn btn-primary">Re-run Evaluation</button>
          </div>
        </form>
      </section>

      <section class="grid-kpi">
        <div class="kpi-card ok">
          <div class="kpi-label">Best Model</div>
          <div class="kpi-value" style="font-size:16px;line-height:1.3;">${escapeHtml(bm.name)}</div>
          <div class="kpi-foot">${escapeHtml(bm.family)}</div>
        </div>
        <div class="kpi-card battery">
          <div class="kpi-label">Held-Out Test RMSE</div>
          <div class="kpi-value">${fmtNum(bm.rmse, 2)}<span class="kpi-unit">kW</span></div>
          <div class="kpi-foot">MAE: ${fmtNum(bm.mae, 2)} kW · nMAE: ${fmtNum(bm.nmaePct, 1)}%</div>
        </div>
        <div class="kpi-card wind">
          <div class="kpi-label">Coefficient R²</div>
          <div class="kpi-value">${fmtNum(bm.r2, 3)}</div>
          <div class="kpi-foot">Skill vs 24h Naive: ${bm.skillScore !== null ? fmtNum(bm.skillScore, 3) : '—'}</div>
        </div>
        <div class="kpi-card solar">
          <div class="kpi-label">Train / Test Samples</div>
          <div class="kpi-value">${res.split.trainSamples}<span class="kpi-unit">/ ${res.split.testSamples}</span></div>
          <div class="kpi-foot">Chronological · 0% leakage</div>
        </div>
      </section>

      <section class="card">
        <div class="card-header">
          <div>
            <h2>Backtest: Actual vs. Predicted Output (Held-Out Test Set)</h2>
            <p class="card-desc">Shaded band shows ${escapeHtml(res.split.predictionInterval.level)} (q05: ${res.split.predictionInterval.q05} kW, q95: +${res.split.predictionInterval.q95} kW)</p>
          </div>
        </div>
        <div class="chart-box" id="fc-backtest-chart"></div>
      </section>

      <section class="grid-2">
        <div class="card">
          <div class="card-header"><h2>Model Leaderboard (Sorted by RMSE)</h2></div>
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
          <div class="card-header"><h2>Standardized Feature Weights (Ridge)</h2></div>
          <div id="fc-coef-chart"></div>
        </div>
      </section>

      <section class="grid-2-1">
        <div class="card">
          <div class="card-header">
            <div>
              <h2>Next 24-Hour Operational Forecast</h2>
              <p class="card-desc">Recursive Ridge prediction using ${escapeHtml(res.weatherContext.source)} weather inputs vs. physical model reference</p>
            </div>
          </div>
          <div class="chart-box" id="fc-forward-chart"></div>
        </div>
        <div class="card">
          <div class="card-header"><h2>Evaluation Integrity &amp; Limitations</h2></div>
          <ul class="note-list">
            ${res.limitations.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}
          </ul>
        </div>
      </section>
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
      ariaLabel: `Backtest forecast versus actual power for ${res.assetId}`,
      band: {
        name: '90% Prediction Interval',
        color: '#2563eb',
        lower: res.backtestSeries.map((r) => r.lowerKw),
        upper: res.backtestSeries.map((r) => r.upperKw),
      },
      series: [
        { name: 'Actual', color: '#0f172a', data: res.backtestSeries.map((r) => r.actualKw), width: 2 },
        { name: 'Ridge ML', color: '#2563eb', data: res.backtestSeries.map((r) => r.ridgeKw), width: 1.9 },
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
      { name: 'ML Forecast', color: '#2563eb', data: res.forwardHorizon.map((r) => r.predictedKw), width: 2 },
    ];
    if (res.forwardHorizon.some((r) => r.physicsRefKw !== null)) {
      fwdSeries.push({ name: 'Physics Reference', color: '#0d9488', data: res.forwardHorizon.map((r) => r.physicsRefKw), dash: '5 4', width: 1.6 });
    }
    renderLineChart(root.querySelector('#fc-forward-chart'), {
      labels: res.forwardHorizon.map((r) => r.ts),
      unit: 'kW',
      height: 240,
      ariaLabel: `24-hour forward forecast for ${res.assetId}`,
      band: {
        name: '90% Interval',
        color: '#2563eb',
        lower: res.forwardHorizon.map((r) => r.lowerKw),
        upper: res.forwardHorizon.map((r) => r.upperKw),
      },
      series: fwdSeries,
    });
  }

  await loadAndDraw();
}
