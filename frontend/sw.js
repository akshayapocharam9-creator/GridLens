/**
 * GridLens Service Worker — Safe Static App-Shell Only.
 *
 * STRICT SAFETY RULES:
 *  1. NEVER caches `/api/*`, `/ai`, cross-origin requests, or non-GET requests.
 *  2. Uses NETWORK-FIRST for HTML, JS, CSS, and manifest so deployed updates
 *     never leave users on an incompatible frontend/backend version.
 *  3. Serves cached static shell / `offline.html` ONLY when the network fails,
 *     never presenting stale telemetry or invented data as live.
 */

const SHELL_CACHE = 'gridlens-shell-v1';

const APP_SHELL_ASSETS = [
  '/',
  '/index.html',
  '/offline.html',
  '/manifest.webmanifest',
  '/favicon.ico',
  '/styles/main.css',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/src/main.js',
  '/src/api.js',
  '/src/pwa.js',
  '/src/state.js',
  '/src/utils.js',
  '/src/charts.js',
  '/src/views/overview.js',
  '/src/views/assets.js',
  '/src/views/forecast.js',
  '/src/views/storage.js',
  '/src/views/faults.js',
  '/src/views/reliability.js',
  '/src/views/assistant.js',
  '/src/views/settings.js',
];

function isSensitiveOrDynamicPath(pathname) {
  return (
    pathname.startsWith('/api/') ||
    pathname === '/api' ||
    pathname === '/ai' ||
    pathname.startsWith('/ai/')
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) =>
      // Use individual puts so a single transient miss never breaks SW install
      Promise.allSettled(
        APP_SHELL_ASSETS.map((url) =>
          fetch(url, { cache: 'reload' }).then((res) => {
            if (res.ok) return cache.put(url, res);
            return null;
          })
        )
      )
    )
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== SHELL_CACHE)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Strictly ignore cross-origin requests and ALL API / dynamic endpoints
  if (url.origin !== self.location.origin) return;
  if (isSensitiveOrDynamicPath(url.pathname)) return;
  if (url.pathname === '/sw.js') return;

  // Navigation requests: network-first, falling back cleanly to offline shell
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request, { cache: 'no-cache' })
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put('/index.html', copy));
          }
          return res;
        })
        .catch(async () => {
          const cache = await caches.open(SHELL_CACHE);
          const offline = await cache.match('/offline.html');
          return offline || new Response('Offline — reconnect to access GridLens.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        })
    );
    return;
  }

  // Static app-shell assets: network-first so frontend stays version-matched to backend
  event.respondWith(
    fetch(request, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy));
        }
        return res;
      })
      .catch(async () => {
        const cache = await caches.open(SHELL_CACHE);
        return (await cache.match(request)) || Response.error();
      })
  );
});
