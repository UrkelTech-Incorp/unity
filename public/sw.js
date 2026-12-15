// Basic service worker for PWA offline shell
const CACHE = 'unity-v2';
// Only URLs that exist in BOTH dev and the production build. The old list
// ('/src/main.jsx', ...) 404s in dist/, which makes cache.addAll() reject and
// the worker never install; in dev it served stale source modules cache-first.
const ASSETS = ['/', '/index.html', '/manifest.json'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then(cache => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Never intercept the signaling API (long-poll GETs, POSTs) or cross-origin calls.
  if (e.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  // Network first so a new deploy is never masked by a stale cached shell.
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});
