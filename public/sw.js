/* Nexfix POS Service Worker — version-safe offline shell and static asset cache. */
const CACHE_PREFIX = 'nexfix-pos-';
const CACHE = 'nexfix-pos-v12-pwa';
const BASE_URL = new URL('./', self.registration.scope);
const BASE_PATH = BASE_URL.pathname.endsWith('/') ? BASE_URL.pathname : `${BASE_URL.pathname}/`;
const INDEX_URL = new URL('index.html', BASE_URL);
const SHELL = [BASE_URL.href, INDEX_URL.href];

self.addEventListener('install', (event) => {
  // Keep the current worker active until the user accepts the update.
  // This avoids mixing an old running app with newly activated lazy chunks.
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys
        .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE)
        .map((key) => caches.delete(key))),
    ).then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'USER_ACCEPTED_UPDATE') self.skipWaiting();
});

async function storeSuccessfulResponse(cache, request, response) {
  if (response && response.ok && response.type === 'basic') {
    try {
      await cache.put(request, response.clone());
    } catch {
      // Cache quota/private-mode failures must never block the live response.
    }
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(BASE_PATH)) return;

  // Owner Web is a separate app under the same GitHub Pages origin.
  if (url.pathname.startsWith(`${BASE_PATH}owner/`)) return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const response = await fetch(request, { cache: 'no-cache' });
        if (response.ok) {
          try { await cache.put(INDEX_URL.href, response.clone()); } catch { /* best effort */ }
        }
        return response;
      } catch {
        return await cache.match(INDEX_URL.href) ||
          new Response('Nexfix POS is offline. Connect to the internet and reload.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
      }
    })());
    return;
  }

  const isStaticAsset = /\.(?:m?js|css|svg|png|jpe?g|webp|gif|ico|woff2?|ttf|webmanifest)$/i.test(url.pathname);
  if (!isStaticAsset) return;

  const isHashedAsset = /-[A-Za-z0-9_-]{8,}\.(?:m?js|css|svg|png|jpe?g|webp|gif|ico|woff2?|ttf)$/i.test(url.pathname);
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (isHashedAsset) {
      // Vite's content-hashed assets are immutable: reuse the exact version.
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request, { cache: 'no-cache' });
      return storeSuccessfulResponse(cache, request, response);
    }

    // Mutable shell files (manifest/icons) must prefer the latest network copy.
    try {
      const response = await fetch(request);
      return storeSuccessfulResponse(cache, request, response);
    } catch {
      return await cache.match(request) || Response.error();
    }
  })());
});
