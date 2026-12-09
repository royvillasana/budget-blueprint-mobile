// Cache only the public static app shell and build assets. Auth, banking,
// API responses and visited pages must not be written to Cache Storage.
const CACHE_PREFIX = 'budget-blueprint-';
const CACHE_NAME = CACHE_PREFIX + 'v2';
const SHELL = '/index.html';
const STATIC_PATHS = new Set([
  '/manifest.webmanifest',
  '/apple-touch-icon.png',
  '/icon-192x192.png',
  '/icon-512x512.png',
  '/favicon.ico',
  '/assets/logo.png',
]);
const BUILD_ASSET = /^\/assets\/[\w.-]+-[\w-]{8,}\.(?:js|css|woff2?|png|webp|svg)$/;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME)
    .then((cache) => cache.add(SHELL))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys
      .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
      .map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin ||
      url.search || request.headers.has('authorization')) return;

  if (request.mode === 'navigate') {
    // Do not handle sign-in links or banking callback navigations.
    if (/^\/(?:auth|api|banking)(?:\/|$)/.test(url.pathname)) return;
    event.respondWith(fetch(request).catch(async (error) => {
      const cache = await caches.open(CACHE_NAME);
      const shell = await cache.match(SHELL);
      if (shell) return shell;
      throw error;
    }));
    return;
  }

  if (!STATIC_PATHS.has(url.pathname) && !BUILD_ASSET.test(url.pathname)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    if (response.ok && response.type === 'basic' && !response.redirected &&
        !/\b(?:no-store|private)\b/i.test(response.headers.get('cache-control') || '')) {
      try { await cache.put(request, response.clone()); } catch { /* keep app usable if cache is full */ }
    }
    return response;
  })());
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data?.type === 'CLEAR_CACHE') {
    event.waitUntil(caches.delete(CACHE_NAME).then(() => {
      event.ports[0]?.postMessage({ success: true });
    }));
  }
});
