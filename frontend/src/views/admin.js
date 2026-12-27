import { api } from '../api.js';
import { state } from '../state.js';
import { escapeHtml, showToast } from '../utils.js';

const USER_PAGE_SIZE = 10;
const AUDIT_PAGE_SIZE = 15;

function roleBadgeClass(role) {
  if (role === 'admin') return 'badge-critical';
  if (role === 'operator') return 'badge-info';
  return 'badge-neutral';
}

function statusBadgeClass(status) {
  return status === 'active' ? 'badge-ok' : 'badge-warning';
}

function formatUtc(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${d.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

function formatDetails(details) {
  if (!details || typeof details !== 'object') return '—';
  const entries = Object.entries(details);
  if (!entries.length) return '—';
  const str = entries
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' · ');
  return str.length > 160 ? `${str.slice(0, 157)}…` : str;
}

export async function renderAdmin(container) {
  if (!state.user || state.user.role !== 'admin') {
    container.innerHTML = `
      <section class="card">
        <div class="banner banner-crit" role="alert">
          <span><strong>Administrator access required.</strong> Sign in with an admin account to manage user roles or inspect audit logs.</span>
        </div>
      </section>
    `;
    return;
  }

  let activeTab = 'users';
  const userFilters = { search: '', role: 'all', status: 'all', offset: 0 };
  const auditFilters = { action: 'all', q: '', from: '', to: '', offset: 0 };

  container.innerHTML = `
    <div class="inline-controls" role="tablist" aria-label="Administration sections" style="margin-bottom: 16px;">
      <button type="button" class="btn btn-primary btn-sm" role="tab" aria-selected="true" id="admin-tab-users">User Management</button>
      <button type="button" class="btn btn-secondary btn-sm" role="tab" aria-selected="false" id="admin-tab-audit">Audit Log</button>
    </div>
    <div id="admin-panel-body"></div>
  `;

  const tabUsersBtn = container.querySelector('#admin-tab-users');
  const tabAuditBtn = container.querySelector('#admin-tab-audit');
  const panelBody = container.querySelector('#admin-panel-body');

  function updateTabs() {
    const isUsers = activeTab === 'users';
    tabUsersBtn.className = `btn btn-sm ${isUsers ? 'btn-primary' : 'btn-secondary'}`;
    tabUsersBtn.setAttribute('aria-selected', String(isUsers));
    tabAuditBtn.className = `btn btn-sm ${!isUsers ? 'btn-primary' : 'btn-secondary'}`;
    tabAuditBtn.setAttribute('aria-selected', String(!isUsers));
  }

  async function renderUsersPanel() {
    panelBody.innerHTML = `<div class="loading-state">Loading registered users…</div>`;
    const data = await api.adminUsers({
      search: userFilters.search,
      role: userFilters.role,
      status: userFilters.status,
      limit: USER_PAGE_SIZE,
      offset: userFilters.offset,
    });
    const totalPages = Math.max(1, Math.ceil(data.total / USER_PAGE_SIZE));
    const currentPage = Math.floor(userFilters.offset / USER_PAGE_SIZE) + 1;

    panelBody.innerHTML = `
      <div class="grid-kpi" style="margin-bottom: 16px;">
        <div class="card kpi-card load">
          <div class="kpi-label">Total Accounts</div>
          <div class="kpi-value">${escapeHtml(String(data.summary.total))}</div>
          <div class="kpi-foot">Registered in SQLite</div>
        </div>
        <div class="card kpi-card crit">
          <div class="kpi-label">Administrators</div>
          <div class="kpi-value">${escapeHtml(String(data.summary.admin))}</div>
          <div class="kpi-foot">Env-bootstrapped (protected)</div>
        </div>
        <div class="card kpi-card solar">
          <div class="kpi-label">Operators</div>
          <div class="kpi-value">${escapeHtml(String(data.summary.operator))}</div>
          <div class="kpi-foot">Can mutate fleet data</div>
        </div>
        <div class="card kpi-card ok">
          <div class="kpi-label">Viewers</div>
          <div class="kpi-value">${escapeHtml(String(data.summary.viewer))}</div>
          <div class="kpi-foot">Read-only access</div>
        </div>
      </div>

      <section class="card">
        <div class="card-header">
          <div>
            <h2>Registered Users</h2>
            <p class="card-desc">Promote trusted viewers to operator or revoke operator access. Admin accounts are protected and cannot be assigned via self-registration or this panel.</p>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" id="admin-users-refresh">Refresh</button>
        </div>

        <form class="admin-filter-row" id="admin-users-filter">
          <input type="text" id="admin-user-search" placeholder="Search email or name…" value="${escapeHtml(userFilters.search)}" style="max-width: 240px;" aria-label="Search users">
          <select id="admin-user-role" style="max-width: 150px;" aria-label="Filter by role">
            <option value="all" ${userFilters.role === 'all' ? 'selected' : ''}>All roles</option>
            <option value="admin" ${userFilters.role === 'admin' ? 'selected' : ''}>Admin</option>
            <option value="operator" ${userFilters.role === 'operator' ? 'selected' : ''}>Operator</option>
            <option value="viewer" ${userFilters.role === 'viewer' ? 'selected' : ''}>Viewer</option>
          </select>
          <select id="admin-user-status" style="max-width: 150px;" aria-label="Filter by account status">
            <option value="all" ${userFilters.status === 'all' ? 'selected' : ''}>All statuses</option>
            <option value="active" ${userFilters.status === 'active' ? 'selected' : ''}>Active</option>
            <option value="disabled" ${userFilters.status === 'disabled' ? 'selected' : ''}>Disabled</option>
          </select>
          <button type="submit" class="btn btn-primary btn-sm">Apply</button>
        </form>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>User</th>
                <th>Email</th>
                <th>Role</th>
                <th>Status</th>
                <th>Registered</th>
                <th>Last Login</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${data.users.length === 0
                ? `<tr><td colspan="7" class="empty-state">No users match the current filters.</td></tr>`
                : data.users.map((u) => {
                    const isProtected = u.role === 'admin' || u.id === state.user.id;
                    const actionHtml = isProtected
                      ? `<span class="badge badge-neutral">Protected</span>`
                      : u.role === 'viewer'
                        ? `<button type="button" class="btn btn-primary btn-sm" data-role-action="operator" data-user-id="${escapeHtml(u.id)}" data-user-email="${escapeHtml(u.email)}" aria-label="Promote ${escapeHtml(u.email)} to operator">Promote to Operator</button>`
                        : `<button type="button" class="btn btn-secondary btn-sm" data-role-action="viewer" data-user-id="${escapeHtml(u.id)}" data-user-email="${escapeHtml(u.email)}" aria-label="Revoke operator role from ${escapeHtml(u.email)}">Revoke Operator</button>`;
                    return `
                      <tr>
                        <td><strong>${escapeHtml(u.displayName)}</strong></td>
                        <td><code>${escapeHtml(u.email)}</code></td>
                        <td><span class="badge ${roleBadgeClass(u.role)}">${escapeHtml(u.role)}</span></td>
                        <td><span class="badge ${statusBadgeClass(u.status)}">${escapeHtml(u.status)}</span></td>
                        <td>${escapeHtml(formatUtc(u.createdAt))}</td>
                        <td>${escapeHtml(formatUtc(u.lastLoginAt))}</td>
                        <td>${actionHtml}</td>
                      </tr>
                    `;
                  }).join('')}
            </tbody>
          </table>
        </div>

        <div class="admin-pagination">
          <span class="card-desc">Showing ${data.users.length} of ${data.total} user(s) · Page ${currentPage} of ${totalPages}</span>
          <div class="inline-controls">
            <button type="button" class="btn btn-secondary btn-sm" id="admin-users-prev" ${userFilters.offset <= 0 ? 'disabled' : ''}>Previous</button>
            <button type="button" class="btn btn-secondary btn-sm" id="admin-users-next" ${userFilters.offset + USER_PAGE_SIZE >= data.total ? 'disabled' : ''}>Next</button>
          </div>
        </div>
      </section>
    `;

    panelBody.querySelector('#admin-users-refresh')?.addEventListener('click', () => renderUsersPanel().catch(showErr));
    panelBody.querySelector('#admin-users-filter')?.addEventListener('submit', (e) => {
      e.preventDefault();
      userFilters.search = panelBody.querySelector('#admin-user-search')?.value?.trim() || '';
      userFilters.role = panelBody.querySelector('#admin-user-role')?.value || 'all';
      userFilters.status = panelBody.querySelector('#admin-user-status')?.value || 'all';
      userFilters.offset = 0;
      renderUsersPanel().catch(showErr);
    });
    panelBody.querySelector('#admin-users-prev')?.addEventListener('click', () => {
      userFilters.offset = Math.max(0, userFilters.offset - USER_PAGE_SIZE);
      renderUsersPanel().catch(showErr);
    });
    panelBody.querySelector('#admin-users-next')?.addEventListener('click', () => {
      userFilters.offset += USER_PAGE_SIZE;
      renderUsersPanel().catch(showErr);
    });

    panelBody.querySelectorAll('[data-role-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const userId = btn.dataset.userId;
        const email = btn.dataset.userEmail;
        const targetRole = btn.dataset.roleAction;
        btn.disabled = true;
        try {
          await api.adminUpdateUserRole(userId, targetRole);
          showToast(`Updated ${email} to ${targetRole}.`, 'ok');
          await renderUsersPanel();
        } catch (err) {
          showToast(err.message, 'error');
          btn.disabled = false;
        }
      });
    });
  }

  async function renderAuditPanel() {
    panelBody.innerHTML = `<div class="loading-state">Loading audit log…</div>`;
    const data = await api.adminAudit({
      action: auditFilters.action,
      q: auditFilters.q,
      from: auditFilters.from,
      to: auditFilters.to,
      limit: AUDIT_PAGE_SIZE,
      offset: auditFilters.offset,
    });
    const totalPages = Math.max(1, Math.ceil(data.total / AUDIT_PAGE_SIZE));
    const currentPage = Math.floor(auditFilters.offset / AUDIT_PAGE_SIZE) + 1;
    const actionOptions = ['all', ...(data.distinctActions || [])];

    panelBody.innerHTML = `
      <section class="card">
        <div class="card-header">
          <div>
            <h2>Security &amp; Operations Audit Log</h2>
            <p class="card-desc">Immutable record of authentication, role changes, and fleet mutations. Passwords, session tokens, and sensitive keys are redacted.</p>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" id="admin-audit-refresh">Refresh</button>
        </div>

        <form class="admin-filter-row" id="admin-audit-filter">
          <select id="admin-audit-action" style="max-width: 210px;" aria-label="Filter by action">
            ${actionOptions.map((a) => `<option value="${escapeHtml(a)}" ${auditFilters.action === a ? 'selected' : ''}>${a === 'all' ? 'All actions' : escapeHtml(a)}</option>`).join('')}
          </select>
          <input type="text" id="admin-audit-q" placeholder="Search email, target, metadata…" value="${escapeHtml(auditFilters.q)}" style="max-width: 240px;" aria-label="Search audit logs">
          <input type="text" id="admin-audit-from" placeholder="From ISO (optional)" value="${escapeHtml(auditFilters.from)}" style="max-width: 175px;" aria-label="From UTC timestamp">
          <input type="text" id="admin-audit-to" placeholder="To ISO (optional)" value="${escapeHtml(auditFilters.to)}" style="max-width: 175px;" aria-label="To UTC timestamp">
          <button type="submit" class="btn btn-primary btn-sm">Apply</button>
        </form>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>User</th>
                <th>Action</th>
                <th>Target</th>
                <th>Metadata</th>
                <th>IP</th>
              </tr>
            </thead>
            <tbody>
              ${data.entries.length === 0
                ? `<tr><td colspan="6" class="empty-state">No audit events match the current filters.</td></tr>`
                : data.entries.map((entry) => {
                    const actorLabel = entry.userEmail
                      ? `${escapeHtml(entry.userEmail)} (${escapeHtml(entry.userRole || 'user')})`
                      : 'system / anonymous';
                    return `
                      <tr>
                        <td><code style="font-size: 11px;">${escapeHtml(formatUtc(entry.createdAt))}</code></td>
                        <td>${actorLabel}</td>
                        <td><span class="badge badge-info">${escapeHtml(entry.action)}</span></td>
                        <td><code>${escapeHtml(entry.target || '—')}</code></td>
                        <td class="admin-meta-cell">${escapeHtml(formatDetails(entry.details))}</td>
                        <td><code style="font-size: 11px;">${escapeHtml(entry.ipAddress || '—')}</code></td>
                      </tr>
                    `;
                  }).join('')}
            </tbody>
          </table>
        </div>

        <div class="admin-pagination">
          <span class="card-desc">Showing ${data.entries.length} of ${data.total} event(s) · Page ${currentPage} of ${totalPages}</span>
          <div class="inline-controls">
            <button type="button" class="btn btn-secondary btn-sm" id="admin-audit-prev" ${auditFilters.offset <= 0 ? 'disabled' : ''}>Previous</button>
            <button type="button" class="btn btn-secondary btn-sm" id="admin-audit-next" ${auditFilters.offset + AUDIT_PAGE_SIZE >= data.total ? 'disabled' : ''}>Next</button>
          </div>
        </div>
      </section>
    `;

    panelBody.querySelector('#admin-audit-refresh')?.addEventListener('click', () => renderAuditPanel().catch(showErr));
    panelBody.querySelector('#admin-audit-filter')?.addEventListener('submit', (e) => {
      e.preventDefault();
      auditFilters.action = panelBody.querySelector('#admin-audit-action')?.value || 'all';
      auditFilters.q = panelBody.querySelector('#admin-audit-q')?.value?.trim() || '';
      auditFilters.from = panelBody.querySelector('#admin-audit-from')?.value?.trim() || '';
      auditFilters.to = panelBody.querySelector('#admin-audit-to')?.value?.trim() || '';
      auditFilters.offset = 0;
      renderAuditPanel().catch(showErr);
    });
    panelBody.querySelector('#admin-audit-prev')?.addEventListener('click', () => {
      auditFilters.offset = Math.max(0, auditFilters.offset - AUDIT_PAGE_SIZE);
      renderAuditPanel().catch(showErr);
    });
    panelBody.querySelector('#admin-audit-next')?.addEventListener('click', () => {
      auditFilters.offset += AUDIT_PAGE_SIZE;
      renderAuditPanel().catch(showErr);
    });
  }

  function showErr(err) {
    panelBody.innerHTML = `<div class="card"><div class="banner banner-crit" role="alert"><span>${escapeHtml(err.message)}</span></div></div>`;
  }

  tabUsersBtn.addEventListener('click', () => {
    activeTab = 'users';
    updateTabs();
    renderUsersPanel().catch(showErr);
  });
  tabAuditBtn.addEventListener('click', () => {
    activeTab = 'audit';
    updateTabs();
    renderAuditPanel().catch(showErr);
  });

  updateTabs();
  await renderUsersPanel();
}
