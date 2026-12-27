import { api } from '../api.js';
import { renderLineChart } from '../charts.js';
import { state } from '../state.js';
import { escapeHtml, fmtNum, fmtTimeShort, showToast } from '../utils.js';

export async function renderAssets(root) {
  const { assets } = await api.assets();
  if (!assets.some((a) => a.id === state.selectedAssetId) && assets.length > 0) {
    state.selectedAssetId = assets[0].id;
  }

  const [detail, tel, runsRes] = await Promise.all([
    api.assetDetail(state.selectedAssetId),
    api.telemetry({ assetId: state.selectedAssetId, limit: 120 }),
    api.ingestionRuns(),
  ]);

  const a = detail.asset;
  const qa = detail.qualityAudit;
  const latest = detail.latest;

  root.innerHTML = `
    <section class="card">
      <div class="card-header">
        <div>
          <h2>Monitored Renewable &amp; Grid IoT Assets</h2>
          <p class="card-desc">Select an asset to inspect voltage, current, power, temperature, weather coupling, and data quality audit</p>
        </div>
        <a href="/api/reports/telemetry.csv?assetId=${encodeURIComponent(a.id)}" class="btn btn-secondary btn-sm">Export ${escapeHtml(a.id)} CSV</a>
      </div>
      <div class="grid-kpi">
        ${assets.map((item) => `
          <button type="button" class="kpi-card ${escapeHtml(item.type)} ${item.id === state.selectedAssetId ? 'asset-card-selected' : ''}" data-select-asset="${escapeHtml(item.id)}" style="text-align:left;cursor:pointer;">
            <div class="kpi-label">${escapeHtml(item.id)} · ${escapeHtml(item.type)}</div>
            <div class="kpi-value" style="font-size:21px;">${item.latest ? fmtNum(item.latest.power_kw, 1) : '—'}<span class="kpi-unit">kW</span></div>
            <div class="kpi-foot">${escapeHtml(item.name)}</div>
            <div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;">
              <span class="badge badge-${item.openFaults > 0 ? 'warning' : 'online'}">${item.openFaults > 0 ? `${item.openFaults} open fault(s)` : 'healthy'}</span>
              ${item.type === 'battery' && item.latest?.soc_pct !== null ? `<span class="badge badge-battery">SoC ${fmtNum(item.latest.soc_pct, 0)}%</span>` : ''}
            </div>
          </button>
        `).join('')}
      </div>
    </section>

    <section class="grid-2-1">
      <div class="card">
        <div class="card-header">
          <div>
            <h2>${escapeHtml(a.id)} — Actual vs. Expected Output (last 120 samples)</h2>
            <p class="card-desc">${escapeHtml(a.site_name)} · Rated ${a.rated_capacity_kw} kW · Nominal ${a.nominal_voltage_v} V</p>
          </div>
        </div>
        <div class="chart-box" id="asset-power-chart"></div>
      </div>
      <div class="card">
        <div class="card-header"><h2>Latest Sensor Snapshot &amp; Audit</h2></div>
        ${latest ? `
          <div class="table-wrap">
            <table>
              <tbody>
                <tr><th>Timestamp</th><td class="num">${escapeHtml(fmtTimeShort(latest.ts))}</td></tr>
                <tr><th>Voltage / Current</th><td class="num">${fmtNum(latest.voltage_v, 1)} V / ${fmtNum(latest.current_a, 1)} A</td></tr>
                <tr><th>Active Power</th><td class="num">${fmtNum(latest.power_kw, 2)} kW</td></tr>
                <tr><th>Frequency / PF</th><td class="num">${fmtNum(latest.frequency_hz, 2)} Hz / ${fmtNum(latest.power_factor, 2)}</td></tr>
                <tr><th>Temperature</th><td class="num">${fmtNum(latest.temperature_c, 1)} °C</td></tr>
                ${a.type === 'solar' ? `<tr><th>Irradiance</th><td class="num">${fmtNum(latest.irradiance_wm2, 0)} W/m²</td></tr>` : ''}
                ${a.type === 'wind' ? `<tr><th>Wind Speed</th><td class="num">${fmtNum(latest.wind_speed_ms, 2)} m/s</td></tr>` : ''}
                ${a.type === 'battery' ? `<tr><th>State of Charge</th><td class="num">${fmtNum(latest.soc_pct, 1)} %</td></tr>` : ''}
                <tr><th>Data Quality</th><td class="num"><span class="badge badge-${escapeHtml(latest.data_quality)}">${escapeHtml(latest.data_quality)}</span></td></tr>
                <tr><th>Provenance</th><td class="num"><span class="mono" style="font-size:11px;">${escapeHtml(latest.source)}</span></td></tr>
              </tbody>
            </table>
          </div>
        ` : '<div class="empty-state">No telemetry recorded yet.</div>'}
        <div style="margin-top:12px;font-size:12px;color:var(--text-secondary);">
          <strong>Quality Audit:</strong> ${qa.valid} valid · ${qa.imputed} imputed · ${qa.suspect} suspect · ${qa.gaps.totalMissingIntervals} missing interval gap(s)
        </div>
      </div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-header">
          <div>
            <h2>Ingest Real CSV Telemetry (Data Validation Pipeline)</h2>
            <p class="card-desc">Upload or paste CSV with columns <code>timestamp,power_kw</code> (optional: voltage_v, current_a, temperature_c, irradiance_wm2, wind_speed_ms, soc_pct). Duplicates, out-of-range spikes, missing values, and stuck sensors are automatically flagged.</p>
          </div>
        </div>
        <form id="csv-upload-form">
          <div class="field" style="margin-bottom:10px;">
            <label for="csv-file">Choose CSV file (optional)</label>
            <input type="file" id="csv-file" accept=".csv,text/csv">
          </div>
          <div class="field" style="margin-bottom:10px;">
            <label for="csv-text">Or paste CSV data</label>
            <textarea id="csv-text" rows="5" placeholder="timestamp,power_kw,voltage_v,temperature_c,irradiance_wm2&#10;2026-12-28T06:00:00Z,12.4,414.2,32.1,420"></textarea>
          </div>
          <div class="inline-controls">
            <button type="submit" class="btn btn-primary btn-sm">Validate &amp; Ingest into ${escapeHtml(a.id)}</button>
          </div>
        </form>
        <div id="csv-result" style="margin-top:12px;"></div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2>Recent Ingestion Runs</h2>
            <p class="card-desc">Traceable log of CSV uploads &amp; IoT gateway batches</p>
          </div>
        </div>
        ${runsRes.runs.length === 0 ? '<div class="empty-state">No external uploads recorded yet. Bundled 30-day dataset is active.</div>' : `
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Asset</th><th>Source</th><th class="num">Recv</th><th class="num">Added</th><th class="num">Dup</th><th class="num">Imp</th><th class="num">Sus</th><th class="num">Rej</th>
                </tr>
              </thead>
              <tbody>
                ${runsRes.runs.slice(0, 8).map((r) => `
                  <tr>
                    <td>${escapeHtml(r.asset_id || '—')}</td>
                    <td><span class="mono" style="font-size:11px;">${escapeHtml(r.source)}</span></td>
                    <td class="num">${r.rows_received}</td>
                    <td class="num">${r.rows_inserted}</td>
                    <td class="num">${r.rows_duplicate}</td>
                    <td class="num">${r.rows_imputed}</td>
                    <td class="num">${r.rows_suspect}</td>
                    <td class="num">${r.rows_rejected}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>
    </section>

    <section class="card">
      <div class="card-header"><h2>Recent Raw Telemetry Table (${tel.rows.length} shown, newest first)</h2></div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Timestamp</th>
              <th class="num">Power (kW)</th>
              <th class="num">Expected (kW)</th>
              <th class="num">Voltage (V)</th>
              <th class="num">Current (A)</th>
              <th class="num">Temp (°C)</th>
              <th>Quality</th>
              <th>Flags</th>
              <th>Source</th>
            </tr>
          </thead>
          <tbody>
            ${[...tel.rows].reverse().slice(0, 20).map((r) => `
              <tr>
                <td class="mono" style="font-size:12px;">${escapeHtml(fmtTimeShort(r.ts))}</td>
                <td class="num">${fmtNum(r.power_kw, 2)}</td>
                <td class="num">${r.expected_power_kw !== null ? fmtNum(r.expected_power_kw, 2) : '—'}</td>
                <td class="num">${fmtNum(r.voltage_v, 1)}</td>
                <td class="num">${fmtNum(r.current_a, 1)}</td>
                <td class="num">${fmtNum(r.temperature_c, 1)}</td>
                <td><span class="badge badge-${escapeHtml(r.data_quality)}">${escapeHtml(r.data_quality)}</span></td>
                <td class="mono" style="font-size:11px;">${r.quality_flags.length ? escapeHtml(r.quality_flags.join(', ')) : '—'}</td>
                <td class="mono" style="font-size:11px;">${escapeHtml(r.source)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </section>
  `;

  root.querySelectorAll('[data-select-asset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedAssetId = btn.dataset.selectAsset;
      renderAssets(root);
    });
  });

  const series = [
    { name: 'Actual Power', color: a.type === 'wind' ? '#0d9488' : (a.type === 'solar' ? '#d97706' : (a.type === 'battery' ? '#2563eb' : '#334155')), data: tel.rows.map((r) => r.power_kw), width: 2 },
  ];
  if (a.type === 'solar' || a.type === 'wind') {
    series.push({ name: 'Expected (Weather-Adjusted)', color: '#64748b', data: tel.rows.map((r) => r.expected_power_kw ?? null), dash: '5 4', width: 1.6 });
  }
  renderLineChart(root.querySelector('#asset-power-chart'), {
    labels: tel.rows.map((r) => r.ts),
    unit: 'kW',
    height: 260,
    ariaLabel: `${a.id} actual versus expected power output`,
    series,
  });

  const fileInput = root.querySelector('#csv-file');
  const csvTextarea = root.querySelector('#csv-text');
  fileInput?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    csvTextarea.value = await file.text();
  });

  const form = root.querySelector('#csv-upload-form');
  const resultBox = root.querySelector('#csv-result');
  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const csv = csvTextarea.value.trim();
    if (!csv) {
      showToast('Paste CSV content or choose a CSV file first.', 'error');
      return;
    }
    const filename = fileInput?.files?.[0]?.name || 'manual-paste.csv';
    try {
      const { report } = await api.uploadCsv({ assetId: a.id, csv, filename });
      resultBox.innerHTML = `
        <div class="banner banner-ok">
          <span>
            <strong>Ingestion complete:</strong> ${report.rowsInserted} inserted, ${report.rowsDuplicate} duplicates skipped,
            ${report.rowsImputed} imputed, ${report.rowsSuspect} suspect, ${report.rowsRejected} rejected.
          </span>
        </div>
      `;
      showToast(`Ingested ${report.rowsInserted} rows into ${a.id}.`, 'ok');
      setTimeout(() => renderAssets(root), 800);
    } catch (err) {
      resultBox.innerHTML = `<div class="banner banner-crit">${escapeHtml(err.message)}</div>`;
      showToast(err.message, 'error');
    }
  });
}
