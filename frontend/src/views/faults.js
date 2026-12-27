import { api } from '../api.js';
import { escapeHtml, fmtNum, fmtTimeShort, showToast } from '../utils.js';

export async function renderFaults(root, { updateFaultBadge }) {
  let status = 'all';
  let severity = 'all';
  let assetId = 'all';

  const { assets } = await api.assets();

  async function loadAndDraw() {
    const res = await api.faults({ status, severity, assetId });
    updateFaultBadge(res.summary.open);

    root.innerHTML = `
      <section class="grid-kpi">
        <div class="kpi-card crit">
          <div class="kpi-label">Open Critical</div>
          <div class="kpi-value">${res.summary.openCritical}</div>
          <div class="kpi-foot">Immediate inspection</div>
        </div>
        <div class="kpi-card solar">
          <div class="kpi-label">Open Warning</div>
          <div class="kpi-value">${res.summary.openWarning}</div>
          <div class="kpi-foot">Monitor &amp; schedule</div>
        </div>
        <div class="kpi-card battery">
          <div class="kpi-label">Acknowledged</div>
          <div class="kpi-value">${res.summary.acknowledged}</div>
          <div class="kpi-foot">In maintenance workflow</div>
        </div>
        <div class="kpi-card ok">
          <div class="kpi-label">Resolved</div>
          <div class="kpi-value">${res.summary.resolved}</div>
          <div class="kpi-foot">${res.summary.total} total logged</div>
        </div>
      </section>

      <section class="card">
        <div class="card-header">
          <div>
            <h2>Automated Fault Detection &amp; Maintenance Queue</h2>
            <p class="card-desc">Weather-adjusted PV/wind underperformance, BMS SoC/thermal excursions, grid overloads, and stuck-sensor diagnostics</p>
          </div>
          <a href="/api/reports/faults.csv" class="btn btn-secondary btn-sm">Export Fault Log CSV</a>
        </div>

        <form id="fault-filters" class="inline-controls" style="margin-bottom:14px;">
          <select id="flt-status" aria-label="Filter by status" style="width:auto;">
            <option value="all" ${status === 'all' ? 'selected' : ''}>All statuses</option>
            <option value="open" ${status === 'open' ? 'selected' : ''}>Open</option>
            <option value="acknowledged" ${status === 'acknowledged' ? 'selected' : ''}>Acknowledged</option>
            <option value="resolved" ${status === 'resolved' ? 'selected' : ''}>Resolved</option>
          </select>
          <select id="flt-sev" aria-label="Filter by severity" style="width:auto;">
            <option value="all" ${severity === 'all' ? 'selected' : ''}>All severities</option>
            <option value="critical" ${severity === 'critical' ? 'selected' : ''}>Critical</option>
            <option value="warning" ${severity === 'warning' ? 'selected' : ''}>Warning</option>
          </select>
          <select id="flt-asset" aria-label="Filter by asset" style="width:auto;">
            <option value="all" ${assetId === 'all' ? 'selected' : ''}>All assets</option>
            ${assets.map((a) => `<option value="${escapeHtml(a.id)}" ${assetId === a.id ? 'selected' : ''}>${escapeHtml(a.id)}</option>`).join('')}
          </select>
          <button type="submit" class="btn btn-secondary btn-sm">Apply</button>
        </form>

        ${res.faults.length === 0 ? '<div class="empty-state">No faults match the current filters.</div>' : `
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Severity</th>
                  <th>Status</th>
                  <th>Asset</th>
                  <th>Diagnosis &amp; Action</th>
                  <th class="num">Observed / Exp</th>
                  <th>Timestamp</th>
                  <th>Workflow</th>
                </tr>
              </thead>
              <tbody>
                ${res.faults.map((f) => `
                  <tr>
                    <td><span class="badge badge-${escapeHtml(f.severity)}">${escapeHtml(f.severity)}</span></td>
                    <td><span class="badge badge-${escapeHtml(f.status)}">${escapeHtml(f.status)}</span></td>
                    <td><strong>${escapeHtml(f.asset_id)}</strong><br><span class="mono" style="font-size:11px;color:var(--text-muted);">${escapeHtml(f.fault_type)}</span></td>
                    <td style="white-space:normal;min-width:260px;max-width:420px;">
                      <strong>${escapeHtml(f.title)}</strong>
                      <div style="font-size:12px;color:var(--text-secondary);margin-top:2px;">${escapeHtml(f.description)}</div>
                      <div style="font-size:11.5px;color:#0f766e;margin-top:3px;">Action: ${escapeHtml(f.recommended_action || 'Inspect asset.')}</div>
                      ${f.operator_note ? `<div style="font-size:11.5px;color:var(--text-muted);margin-top:2px;">Note: ${escapeHtml(f.operator_note)}</div>` : ''}
                    </td>
                    <td class="num">${f.observed_value !== null ? fmtNum(f.observed_value, 1) : '—'} / ${f.expected_value !== null ? fmtNum(f.expected_value, 1) : '—'}</td>
                    <td class="mono" style="font-size:11.5px;">${escapeHtml(fmtTimeShort(f.ts))}</td>
                    <td>
                      <div class="inline-controls">
                        ${f.status === 'open' ? `<button type="button" class="btn btn-secondary btn-sm" data-fault-action="acknowledged" data-fault-id="${f.id}">Acknowledge</button>` : ''}
                        ${f.status !== 'resolved' ? `<button type="button" class="btn btn-primary btn-sm" data-fault-action="resolved" data-fault-id="${f.id}">Resolve</button>` : ''}
                        ${f.status === 'resolved' ? `<button type="button" class="btn btn-secondary btn-sm" data-fault-action="open" data-fault-id="${f.id}">Reopen</button>` : ''}
                      </div>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </section>
    `;

    root.querySelector('#fault-filters')?.addEventListener('submit', (e) => {
      e.preventDefault();
      status = root.querySelector('#flt-status').value;
      severity = root.querySelector('#flt-sev').value;
      assetId = root.querySelector('#flt-asset').value;
      loadAndDraw();
    });

    root.querySelectorAll('[data-fault-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.faultId;
        const nextStatus = btn.dataset.faultAction;
        try {
          await api.updateFault(id, {
            status: nextStatus,
            note: nextStatus === 'resolved' ? 'Resolved by operator via GridLens queue' : undefined,
          });
          showToast(`Fault #${id} marked ${nextStatus}.`, 'ok');
          loadAndDraw();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  }

  await loadAndDraw();
}
