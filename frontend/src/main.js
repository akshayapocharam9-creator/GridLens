import { api } from './api.js';
import { initAuth } from './auth.js';
import { initPwa } from './pwa.js';
import { state } from './state.js';
import { escapeHtml, provenanceLabel, showToast } from './utils.js';
import { renderAdmin } from './views/admin.js';
import { renderAssets } from './views/assets.js';
import { renderAssistant } from './views/assistant.js';
import { renderFaults } from './views/faults.js';
import { renderForecast } from './views/forecast.js';
import { renderOverview } from './views/overview.js';
import { renderReliability } from './views/reliability.js';
import { renderSettings } from './views/settings.js';
import { renderStorage } from './views/storage.js';

const ROUTES = {
  overview: { title: 'Overview', subtitle: 'Renewable microgrid energy balance, KPIs & fleet health', render: renderOverview },
  assets: { title: 'Assets & IoT', subtitle: 'Solar, wind, storage & feeder telemetry with CSV validation pipeline', render: renderAssets },
  forecast: { title: 'AI Forecasting', subtitle: 'Multi-model evaluation with strict chronological train/test splits', render: renderForecast },
  storage: { title: 'Storage & Dispatch', subtitle: 'Physically constrained battery peak-shaving & tariff optimizer', render: renderStorage },
  faults: { title: 'Faults & Maintenance', subtitle: 'Automated diagnostics, severity queue & operator workflow', render: renderFaults },
  reliability: { title: 'Reliability & Shadow', subtitle: 'Scale-invariant drift monitoring, shadow calibration & decision transparency (advisory only)', render: renderReliability },
  assistant: { title: 'Assistant & Reports', subtitle: 'Context-grounded energy Q&A and traceable CSV/JSON exports', render: renderAssistant },
  settings: { title: 'Settings', subtitle: 'Site coordinates, tariffs, emission factors & alert thresholds', render: renderSettings },
  admin: { title: 'Administration', subtitle: 'Admin-only user role management & security audit logs', render: renderAdmin },
};

const mainView = document.getElementById('main-view');
const pageTitle = document.getElementById('page-title');
const pageSubtitle = document.getElementById('page-subtitle');
const provenancePill = document.getElementById('provenance-pill');
const clockEl = document.getElementById('clock');
const healthDot = document.getElementById('health-dot');
const healthLabel = document.getElementById('health-label');
const healthMeta = document.getElementById('health-meta');
const faultBadge = document.getElementById('nav-fault-badge');
const simTickBtn = document.getElementById('btn-sim-tick');
const sidebar = document.getElementById('sidebar');
const mobileBtn = document.getElementById('mobile-menu-btn');
const backdrop = document.getElementById('mobile-backdrop');

function updateClock() {
  clockEl.textContent = new Date().toLocaleTimeString('en-IN', { hour12: false });
}
updateClock();
setInterval(updateClock, 1000);

function updateFaultBadge(count) {
  if (!faultBadge) return;
  if (count > 0) {
    faultBadge.textContent = String(count);
    faultBadge.hidden = false;
  } else {
    faultBadge.hidden = true;
  }
}

function updateChrome(overviewData) {
  if (!overviewData) return;
  const prov = overviewData.dataProvenance || [];
  provenancePill.textContent = `Source: ${provenanceLabel(prov)}`;
  provenancePill.classList.toggle('live', prov.includes('live_iot'));
  updateFaultBadge(overviewData.faults?.open || 0);
}

async function pollHealth() {
  try {
    const h = await api.health();
    state.health = h;
    healthDot.className = 'status-dot ok';
    healthLabel.textContent = 'Backend Online';
    healthMeta.textContent = `AI: ${h.aiAssistant.configured ? 'OpenAI' : 'Rule-based'} · ${h.database.telemetryRows.toLocaleString()} rows`;
    updateFaultBadge(h.openFaults || 0);
  } catch {
    healthDot.className = 'status-dot err';
    healthLabel.textContent = 'Backend Offline';
    healthMeta.textContent = 'Cannot reach /api/health';
  }
}

function closeMobileNav() {
  sidebar.classList.remove('open');
  backdrop.hidden = true;
  mobileBtn.setAttribute('aria-expanded', 'false');
}

mobileBtn?.addEventListener('click', () => {
  const open = sidebar.classList.toggle('open');
  backdrop.hidden = !open;
  mobileBtn.setAttribute('aria-expanded', String(open));
});
backdrop?.addEventListener('click', closeMobileNav);

async function navigate(routeKey) {
  const key = ROUTES[routeKey] ? routeKey : 'overview';
  state.route = key;
  const meta = ROUTES[key];
  pageTitle.textContent = meta.title;
  pageSubtitle.textContent = meta.subtitle;

  document.querySelectorAll('.nav-link').forEach((link) => {
    const isActive = link.dataset.route === key;
    link.classList.toggle('active', isActive);
    if (isActive) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });

  closeMobileNav();
  mainView.innerHTML = `<div class="loading-state">Loading ${escapeHtml(meta.title)}…</div>`;

  try {
    await meta.render(mainView, { updateChrome, updateFaultBadge });
  } catch (err) {
    mainView.innerHTML = `
      <div class="card">
        <div class="banner banner-crit" role="alert">
          <span><strong>Unable to load ${escapeHtml(meta.title)}:</strong> ${escapeHtml(err.message)}</span>
          <button type="button" class="btn btn-sm btn-secondary" id="retry-route">Retry</button>
        </div>
      </div>
    `;
    mainView.querySelector('#retry-route')?.addEventListener('click', () => navigate(key));
  }
}

simTickBtn?.addEventListener('click', async () => {
  simTickBtn.disabled = true;
  try {
    const res = await api.simulateTick();
    showToast(`Simulated IoT tick recorded (${res.assetsUpdated} assets updated).`, 'ok');
    pollHealth();
    if (['overview', 'assets', 'faults'].includes(state.route)) {
      navigate(state.route);
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    simTickBtn.disabled = false;
  }
});

window.addEventListener('hashchange', () => {
  const hash = window.location.hash.replace(/^#/, '') || 'overview';
  navigate(hash);
});

// Initial boot
pollHealth();
setInterval(pollHealth, 30_000);
initAuth({
  onAuthChange: () => {
    if (['admin', 'assistant', 'settings', 'faults', 'assets'].includes(state.route)) {
      navigate(state.route);
    }
  },
});
navigate(window.location.hash.replace(/^#/, '') || 'overview');
initPwa({
  onReconnect: () => {
    pollHealth();
    navigate(state.route);
  },
});
