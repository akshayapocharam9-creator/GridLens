/**
 * Minimal, accessible Account / Sign-In / Registration modal for GridLens.
 * Supports Guest Read-Only Showcase mode and authenticated RBAC sessions
 * (`viewer`, `operator`, `admin`). Reuses existing `.pwa-modal-card` styles.
 */
import { api } from './api.js';
import { state } from './state.js';
import { escapeHtml, showToast } from './utils.js';

let modalEl = null;
let onAuthChangeCb = null;

function updateAccountButton() {
  const btn = document.getElementById('btn-account');
  const adminNav = document.getElementById('nav-admin-link');
  if (adminNav) {
    adminNav.hidden = !(state.user && state.user.role === 'admin');
  }
  if (!btn) return;
  if (state.user) {
    btn.textContent = `${state.user.displayName} (${state.user.role})`;
    btn.title = `Signed in as ${state.user.email} (${state.user.role}). Click to manage account.`;
    btn.classList.add('account-signed-in');
  } else {
    btn.textContent = state.authRequired ? 'Sign In' : 'Guest Mode';
    btn.title = state.authRequired
      ? 'Sign in or create a viewer account. Guest browsing is read-only.'
      : 'Local dev mode (authentication optional). Click to sign in or register.';
    btn.classList.remove('account-signed-in');
  }
}

function closeModal() {
  if (modalEl) {
    modalEl.remove();
    modalEl = null;
  }
}

function openAccountModal(initialTab = 'login') {
  closeModal();
  const backdrop = document.createElement('div');
  backdrop.className = 'pwa-modal-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-labelledby', 'auth-modal-title');

  function render() {
    if (state.user) {
      backdrop.innerHTML = `
        <div class="pwa-modal-card">
          <h2 id="auth-modal-title">Account</h2>
          <p class="pwa-modal-intro">
            Signed in as <strong>${escapeHtml(state.user.displayName)}</strong> (${escapeHtml(state.user.email)}).
          </p>
          <p class="pwa-modal-note">
            <strong>Role:</strong> <code>${escapeHtml(state.user.role)}</code><br>
            ${state.user.role === 'viewer'
              ? 'Viewer accounts have read-only access to fleet data and a private AI assistant thread. Fleet changes require an operator or admin role.'
              : 'Your role can ingest telemetry, manage faults, persist reliability snapshots, and update settings.'}
          </p>
          <div class="pwa-modal-actions" style="gap: 8px;">
            <button type="button" class="btn btn-secondary" id="auth-close-btn">Close</button>
            <button type="button" class="btn btn-primary" id="auth-logout-btn">Sign Out</button>
          </div>
        </div>
      `;
      backdrop.querySelector('#auth-close-btn')?.addEventListener('click', closeModal);
      backdrop.querySelector('#auth-logout-btn')?.addEventListener('click', async () => {
        try {
          await api.authLogout();
          state.user = null;
          updateAccountButton();
          showToast('Signed out. Switched to Guest Demo Mode.', 'ok');
          closeModal();
          onAuthChangeCb?.();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
      return;
    }

    let tab = initialTab;
    const drawForm = (errorMsg = '') => {
      const isReg = tab === 'register';
      backdrop.innerHTML = `
        <div class="pwa-modal-card">
          <h2 id="auth-modal-title">${isReg ? 'Create Viewer Account' : 'Sign In to GridLens'}</h2>
          <div class="auth-tabs" role="tablist" aria-label="Authentication mode">
            <button type="button" class="auth-tab ${!isReg ? 'active' : ''}" role="tab" aria-selected="${!isReg}" id="tab-login">Sign In</button>
            <button type="button" class="auth-tab ${isReg ? 'active' : ''}" role="tab" aria-selected="${isReg}" id="tab-register">Register</button>
          </div>
          ${errorMsg ? `<div class="auth-error" role="alert">${escapeHtml(errorMsg)}</div>` : ''}
          <form id="auth-form" novalidate>
            ${isReg ? `
              <div class="field" style="margin-bottom: 10px;">
                <label for="auth-name">Display name</label>
                <input id="auth-name" type="text" required minlength="2" maxlength="80" autocomplete="name" placeholder="e.g. Alex Rivera">
              </div>
            ` : ''}
            <div class="field" style="margin-bottom: 10px;">
              <label for="auth-email">Email address</label>
              <input id="auth-email" type="email" required maxlength="160" autocomplete="email" placeholder="you@example.com">
            </div>
            <div class="field" style="margin-bottom: 12px;">
              <label for="auth-password">Password</label>
              <input id="auth-password" type="password" required minlength="8" maxlength="200" autocomplete="${isReg ? 'new-password' : 'current-password'}" placeholder="Minimum 8 characters">
            </div>
            <p class="pwa-modal-note">
              ${isReg
                ? 'New accounts start with the read-only <code>viewer</code> role and an isolated assistant conversation. Fleet mutations require <code>operator</code> or <code>admin</code>.'
                : 'Browsing dashboards, forecasting, and storage simulation works without signing in (Guest Demo Mode).'}
            </p>
            <div class="pwa-modal-actions" style="gap: 8px;">
              <button type="button" class="btn btn-secondary" id="auth-cancel-btn">Cancel</button>
              <button type="submit" class="btn btn-primary" id="auth-submit-btn">${isReg ? 'Create Account' : 'Sign In'}</button>
            </div>
          </form>
        </div>
      `;

      backdrop.querySelector('#tab-login')?.addEventListener('click', () => {
        tab = 'login';
        drawForm('');
      });
      backdrop.querySelector('#tab-register')?.addEventListener('click', () => {
        tab = 'register';
        drawForm('');
      });
      backdrop.querySelector('#auth-cancel-btn')?.addEventListener('click', closeModal);
      backdrop.querySelector('#auth-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const submitBtn = backdrop.querySelector('#auth-submit-btn');
        const email = backdrop.querySelector('#auth-email')?.value?.trim() || '';
        const password = backdrop.querySelector('#auth-password')?.value || '';
        const displayName = backdrop.querySelector('#auth-name')?.value?.trim() || '';
        if (submitBtn) submitBtn.disabled = true;
        try {
          const res = isReg
            ? await api.authRegister({ email, password, displayName })
            : await api.authLogin({ email, password });
          state.user = res.user;
          updateAccountButton();
          showToast(isReg ? `Account created (${res.user.role}).` : `Welcome back, ${res.user.displayName}.`, 'ok');
          closeModal();
          onAuthChangeCb?.();
        } catch (err) {
          drawForm(err.message);
        }
      });
    };

    drawForm('');
  }

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal();
  });
  document.addEventListener('keydown', function onEsc(e) {
    if (e.key === 'Escape' && modalEl) {
      closeModal();
      document.removeEventListener('keydown', onEsc);
    }
  });

  render();
  document.body.appendChild(backdrop);
  modalEl = backdrop;
  backdrop.querySelector('input, button')?.focus();
}

export async function initAuth({ onAuthChange } = {}) {
  onAuthChangeCb = onAuthChange || null;
  const btn = document.getElementById('btn-account');
  btn?.addEventListener('click', () => openAccountModal('login'));
  try {
    const me = await api.authMe();
    state.user = me.user || null;
    state.authRequired = Boolean(me.authRequired);
  } catch {
    state.user = null;
  }
  updateAccountButton();
}
