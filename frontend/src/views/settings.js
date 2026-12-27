import { api } from '../api.js';
import { escapeHtml, showToast } from '../utils.js';

export async function renderSettings(root) {
  const [{ settings }, health] = await Promise.all([api.getSettings(), api.health()]);

  root.innerHTML = `
    <section class="grid-2-1">
      <form class="card" id="settings-form">
        <div class="card-header">
          <div>
            <h2>Site, Tariff, Carbon &amp; Alert Configuration</h2>
            <p class="card-desc">Changes persist in SQLite and immediately drive fault evaluation, carbon estimates, and storage optimization</p>
          </div>
          <button type="submit" class="btn btn-primary btn-sm">Save Configuration</button>
        </div>

        <h3 style="font-size:13px;margin:6px 0 10px;color:var(--text-secondary);">Site Location (Weather Integration)</h3>
        <div class="form-grid" style="margin-bottom:16px;">
          <div class="field"><label for="set-site">Site Name</label><input id="set-site" type="text" value="${escapeHtml(settings.site.name)}"></div>
          <div class="field"><label for="set-lat">Latitude</label><input id="set-lat" type="number" step="0.0001" min="-90" max="90" value="${settings.site.latitude}"></div>
          <div class="field"><label for="set-lon">Longitude</label><input id="set-lon" type="number" step="0.0001" min="-180" max="180" value="${settings.site.longitude}"></div>
        </div>

        <h3 style="font-size:13px;margin:6px 0 10px;color:var(--text-secondary);">Tariff &amp; Carbon Emission Factors</h3>
        <div class="form-grid" style="margin-bottom:16px;">
          <div class="field"><label for="set-cur">Currency</label>
            <select id="set-cur">
              <option value="INR" ${settings.currency === 'INR' ? 'selected' : ''}>INR (₹)</option>
              <option value="USD" ${settings.currency === 'USD' ? 'selected' : ''}>USD ($)</option>
              <option value="EUR" ${settings.currency === 'EUR' ? 'selected' : ''}>EUR (€)</option>
            </select>
          </div>
          <div class="field"><label for="set-flat">Flat Rate (/kWh)</label><input id="set-flat" type="number" step="0.1" min="0.1" max="100" value="${settings.flatTariffPerKwh}"></div>
          <div class="field"><label for="set-peak">ToU Peak Rate (/kWh)</label><input id="set-peak" type="number" step="0.1" min="0.1" max="150" value="${settings.touPeakRatePerKwh}"></div>
          <div class="field"><label for="set-sh">ToU Shoulder Rate (/kWh)</label><input id="set-sh" type="number" step="0.1" min="0.1" max="150" value="${settings.touShoulderRatePerKwh}"></div>
          <div class="field"><label for="set-off">ToU Off-Peak Rate (/kWh)</label><input id="set-off" type="number" step="0.1" min="0.1" max="150" value="${settings.touOffPeakRatePerKwh}"></div>
          <div class="field"><label for="set-dem">Demand Charge (/kW·mo)</label><input id="set-dem" type="number" step="10" min="0" max="5000" value="${settings.demandChargePerKwMonth}"></div>
          <div class="field"><label for="set-co2">Grid Factor (kg CO₂/kWh)</label><input id="set-co2" type="number" step="0.001" min="0" max="2" value="${settings.gridEmissionFactorKgPerKwh}"></div>
        </div>

        <h3 style="font-size:13px;margin:6px 0 10px;color:var(--text-secondary);">Diagnostic Fault Thresholds</h3>
        <div class="form-grid">
          <div class="field"><label for="set-bat-low">Battery Low SoC (%)</label><input id="set-bat-low" type="number" min="10" max="60" value="${settings.alerts.batteryLowSocPct}"></div>
          <div class="field"><label for="set-bat-crit">Battery Critical SoC (%)</label><input id="set-bat-crit" type="number" min="5" max="40" value="${settings.alerts.batteryCriticalSocPct}"></div>
          <div class="field"><label for="set-bat-tmp">Battery High Temp (°C)</label><input id="set-bat-tmp" type="number" min="25" max="65" value="${settings.alerts.batteryHighTempC}"></div>
          <div class="field"><label for="set-pv-dev">PV Underperformance (%)</label><input id="set-pv-dev" type="number" min="5" max="60" value="${settings.alerts.pvUnderperformancePct}"></div>
          <div class="field"><label for="set-wt-dev">Wind Underperformance (%)</label><input id="set-wt-dev" type="number" min="5" max="60" value="${settings.alerts.windUnderperformancePct}"></div>
          <div class="field"><label for="set-load-hi">Grid High Load (%)</label><input id="set-load-hi" type="number" min="40" max="100" value="${settings.alerts.gridHighLoadPct}"></div>
        </div>
      </form>

      <div class="card">
        <div class="card-header"><h2>System Diagnostics</h2></div>
        <div class="table-wrap">
          <table>
            <tbody>
              <tr><th>Backend Status</th><td class="num"><span class="badge badge-ok">${escapeHtml(health.status)}</span></td></tr>
              <tr><th>Service Version</th><td class="num mono">${escapeHtml(health.version)}</td></tr>
              <tr><th>SQLite Assets</th><td class="num">${health.database.assets}</td></tr>
              <tr><th>Telemetry Rows</th><td class="num">${health.database.telemetryRows.toLocaleString()}</td></tr>
              <tr><th>Open Faults</th><td class="num">${health.openFaults}</td></tr>
              <tr><th>AI Engine Mode</th><td class="num mono" style="font-size:11px;">${escapeHtml(health.aiAssistant.mode)}</td></tr>
              <tr><th>Weather API</th><td class="num">${health.weatherApi.enabled ? 'Open-Meteo Enabled' : 'Offline Mode'}</td></tr>
            </tbody>
          </table>
        </div>
        <p style="font-size:12px;color:var(--text-muted);margin-top:12px;">
          Default emission factor reference: ${escapeHtml(settings.emissionFactorSource)}.
        </p>
      </div>
    </section>
  `;

  const currencySymbols = { INR: '₹', USD: '$', EUR: '€' };
  root.querySelector('#settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const cur = root.querySelector('#set-cur').value;
    try {
      await api.updateSettings({
        currency: cur,
        currencySymbol: currencySymbols[cur] || '₹',
        flatTariffPerKwh: Number(root.querySelector('#set-flat').value),
        touPeakRatePerKwh: Number(root.querySelector('#set-peak').value),
        touShoulderRatePerKwh: Number(root.querySelector('#set-sh').value),
        touOffPeakRatePerKwh: Number(root.querySelector('#set-off').value),
        demandChargePerKwMonth: Number(root.querySelector('#set-dem').value),
        gridEmissionFactorKgPerKwh: Number(root.querySelector('#set-co2').value),
        site: {
          name: root.querySelector('#set-site').value,
          latitude: Number(root.querySelector('#set-lat').value),
          longitude: Number(root.querySelector('#set-lon').value),
        },
        alerts: {
          batteryLowSocPct: Number(root.querySelector('#set-bat-low').value),
          batteryCriticalSocPct: Number(root.querySelector('#set-bat-crit').value),
          batteryHighTempC: Number(root.querySelector('#set-bat-tmp').value),
          pvUnderperformancePct: Number(root.querySelector('#set-pv-dev').value),
          windUnderperformancePct: Number(root.querySelector('#set-wt-dev').value),
          gridHighLoadPct: Number(root.querySelector('#set-load-hi').value),
        },
      });
      showToast('Configuration saved.', 'ok');
      renderSettings(root);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}
