/**
 * GridLens PWA Manager — Installation, Service Worker Updates, and Connectivity State.
 * Strictly client-side shell management; never stores API telemetry offline.
 */

import { showToast } from './utils.js';

function isStandaloneMode() {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  );
}

function detectPlatformGuide() {
  const ua = navigator.userAgent || '';
  const isIos = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isSafari = /Safari/.test(ua) && !/Chrome|Chromium|Edg|OPR/.test(ua);
  const isAndroid = /Android/i.test(ua);
  const isMac = /Macintosh|Mac OS X/i.test(ua);

  if (isIos) {
    return {
      title: 'Install GridLens on iPhone / iPad',
      steps: [
        'Open GridLens in Safari (if you are in another browser, copy the URL into Safari).',
        'Tap the Share button (square with an upward arrow) in the bottom or top toolbar.',
        'Scroll down and tap "Add to Home Screen".',
        'Confirm the name "GridLens" and tap "Add". Launch from your Home Screen for standalone app mode.',
      ],
    };
  }
  if (isSafari && isMac) {
    return {
      title: 'Install GridLens on macOS Safari',
      steps: [
        'In Safari, click "File" in the macOS menu bar.',
        'Choose "Add to Dock…".',
        'Confirm "GridLens" and click "Add". GridLens will run in its own standalone window from the Dock.',
      ],
    };
  }
  if (isAndroid) {
    return {
      title: 'Install GridLens on Android (Chrome)',
      steps: [
        'Tap the three-dot menu (⋮) in the top-right corner of Chrome.',
        'Select "Install app" or "Add to Home screen".',
        'Tap "Install" to add GridLens to your app drawer and home screen.',
      ],
    };
  }
  return {
    title: 'Install GridLens on Desktop (Chrome / Edge)',
    steps: [
      'Click the Install icon inside the right side of the browser address bar (or open the browser menu).',
      'In Chrome: Menu → "Cast, save, and share" → "Install GridLens…".',
      'In Edge: Menu → "Apps" → "Install this site as an app".',
      'Click "Install" to launch GridLens in a clean standalone window.',
    ],
  };
}

function openInstallGuideModal() {
  const existing = document.getElementById('pwa-install-modal');
  if (existing) existing.remove();

  const guide = detectPlatformGuide();
  const backdrop = document.createElement('div');
  backdrop.id = 'pwa-install-modal';
  backdrop.className = 'pwa-modal-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-labelledby', 'pwa-modal-title');

  const card = document.createElement('div');
  card.className = 'pwa-modal-card';

  const heading = document.createElement('h2');
  heading.id = 'pwa-modal-title';
  heading.textContent = guide.title;

  const intro = document.createElement('p');
  intro.className = 'pwa-modal-intro';
  intro.textContent = 'Install GridLens directly from your browser for a fast, distraction-free standalone window — no App Store or Play Store required.';

  const list = document.createElement('ol');
  list.className = 'pwa-modal-steps';
  for (const stepText of guide.steps) {
    const li = document.createElement('li');
    li.textContent = stepText;
    list.appendChild(li);
  }

  const note = document.createElement('p');
  note.className = 'pwa-modal-note';
  note.textContent = 'Live monitoring, forecasting, fault detection, and battery optimization require an active server connection.';

  const actions = document.createElement('div');
  actions.className = 'pwa-modal-actions';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn btn-primary btn-sm';
  closeBtn.textContent = 'Got it';
  const close = () => backdrop.remove();
  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  backdrop.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

  actions.appendChild(closeBtn);
  card.append(heading, intro, list, note, actions);
  backdrop.appendChild(card);
  document.body.appendChild(backdrop);
  closeBtn.focus();
}

export function initPwa({ onReconnect } = {}) {
  const installBtn = document.getElementById('btn-install-app');
  const offlineBanner = document.getElementById('offline-banner');
  const updateBanner = document.getElementById('pwa-update-banner');
  const updateReloadBtn = document.getElementById('btn-pwa-reload');

  // Mark standalone installed mode so CSS can remove unnecessary chrome cleanly
  if (isStandaloneMode()) {
    document.documentElement.classList.add('pwa-standalone');
    if (installBtn) installBtn.hidden = true;
  } else if (installBtn) {
    installBtn.hidden = false;
  }

  // Connectivity detection (never shows stale data as live!)
  function syncOnlineState(notify = false) {
    const online = navigator.onLine;
    if (offlineBanner) offlineBanner.hidden = online;
    document.body.classList.toggle('is-offline', !online);
    if (notify) {
      if (online) {
        showToast('Connection restored — refreshing live data.', 'ok');
        if (typeof onReconnect === 'function') onReconnect();
      } else {
        showToast('You are offline. Live data and optimization require a server connection.', 'error');
      }
    }
  }
  syncOnlineState(false);
  window.addEventListener('online', () => syncOnlineState(true));
  window.addEventListener('offline', () => syncOnlineState(true));

  // Native Chromium install prompt support
  let deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    if (installBtn && !isStandaloneMode()) {
      installBtn.hidden = false;
      installBtn.textContent = 'Install GridLens';
    }
  });

  installBtn?.addEventListener('click', async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      try {
        const { outcome } = await deferredPrompt.userChoice;
        if (outcome === 'accepted') {
          showToast('GridLens installation started.', 'ok');
          installBtn.hidden = true;
        }
      } finally {
        deferredPrompt = null;
      }
    } else {
      openInstallGuideModal();
    }
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    if (installBtn) installBtn.hidden = true;
    document.documentElement.classList.add('pwa-standalone');
    showToast('GridLens installed as an app.', 'ok');
  });

  // Register Service Worker & surface clean update banner when a new version activates
  if ('serviceWorker' in navigator && (window.isSecureContext || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    let waitingWorker = null;
    let refreshing = false;

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (refreshing) return;
      refreshing = true;
      window.location.reload();
    });

    updateReloadBtn?.addEventListener('click', () => {
      if (waitingWorker) {
        waitingWorker.postMessage({ type: 'SKIP_WAITING' });
      } else {
        window.location.reload();
      }
    });

    window.addEventListener('load', async () => {
      try {
        const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        if (reg.waiting) {
          waitingWorker = reg.waiting;
          if (updateBanner) updateBanner.hidden = false;
        }
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', () => {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              waitingWorker = nw;
              if (updateBanner) updateBanner.hidden = false;
            }
          });
        });
        // Periodically check for updates while app stays open (hourly)
        setInterval(() => reg.update().catch(() => {}), 3_600_000);
      } catch {
        // Non-fatal: app functions identically without Service Worker
      }
    });
  }
}
