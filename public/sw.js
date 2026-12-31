// Papilot service worker: cache the static shell only.
//
// API traffic (/api/*) and everything that is not the shell always go straight
// to the network, so a cached page can never serve stale workspace data. The
// shell itself is network-first for navigations (a fresh index.html points at
// the current hashed assets) with the cached copy as an offline fallback;
// hashed /assets/* files are immutable, so they are cache-first.
//
// The cache name carries the build stamp that `npm run build` writes into this
// file (the package version plus a digest of the emitted index.html, see
// scripts/service-worker-version.ts). Every build therefore gets its own cache
// and activate() drops the previous one, so hashed assets from older builds
// stop piling up. The browser also notices the changed file, which is what
// starts the update in the first place.
const CACHE_VERSION = '__PAPILOT_BUILD__';
const CACHE = `papilot-shell-${CACHE_VERSION}`;
const CACHE_PREFIX = 'papilot-shell-';
const SHELL = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/favicon.png',
  '/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-192.png',
  '/icons/icon-maskable-512.png',
];
const SHELL_PATHS = new Set(SHELL);

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys
        // Only the shell caches are ours; a stale build's cache is deleted, the
        // current one is kept, and caches from other origins never appear here.
        .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE)
        .map(key => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // The API is live workspace data: never intercept, never cache.
  if (url.pathname.startsWith('/api/')) return;
  // Embedded documents (the /review/ viewer) are served by the server exactly as
  // they are; caching their HTML as the shell would break them.
  if (url.pathname === '/review' || url.pathname.startsWith('/review/')) return;

  // Only the app shell's own navigations are ours.
  if (request.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/index.html')) {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response.ok) {
            const copy = response.clone();
            event.waitUntil(caches.open(CACHE).then(cache => cache.put('/index.html', copy)));
          }
          return response;
        })
        .catch(() => caches.match('/index.html', { ignoreSearch: true })),
    );
    return;
  }

  const cacheable = url.pathname.startsWith('/assets/') || SHELL_PATHS.has(url.pathname);
  if (!cacheable) return;
  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then(cached => {
      if (cached) return cached;
      return fetch(request).then(response => {
        if (response.ok) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE).then(cache => cache.put(request, copy)));
        }
        return response;
      });
    }),
  );
});
