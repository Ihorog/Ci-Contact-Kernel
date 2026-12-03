/* Offline shell for Ci Point only; no API responses or user data are cached. */
const CACHE = 'ci-local-card-shell-v2';
const PATHS = ['/ci-widget.html', '/ci-local-card.mjs', '/ci-mark-dark.png'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(PATHS)));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('ci-local-card-shell-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => clients.claim()));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.search || !PATHS.includes(url.pathname)) return;
  event.respondWith(fetch(event.request).catch(async () => {
    const hit = await (await caches.open(CACHE)).match(event.request);
    return hit || Response.error();
  }));
});
