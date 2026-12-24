/* عامل الخدمة — يعمل التطبيق دون إنترنت بعد أول زيارة.
   ارفع رقم VERSION عند تغيير قائمة SHELL. */
const VERSION = 'v102';
const CACHE = `fm-shell-${VERSION}`;
const SHELL = [
  './',
  './index.html',
  './app.css',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './icons/nogr-logo.png',
  './vendor/html2canvas.min.js',
  './vendor/jspdf.umd.min.js',
  './vendor/xlsx.full.min.js',
  './vendor/qrcode.js',
];
const FONT_CSS = 'https://fonts.googleapis.com/css2?family=Tajawal:wght@400;500;700;800&display=swap';
const NETWORK_FIRST = /\.(?:html|css|js|webmanifest)$|\/$/;
const VENDOR_PATH = /\/vendor\//;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(SHELL.map((url) => cache.add(url).catch(() => {})));
    await cache.add(FONT_CSS).catch(() => {});
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key !== CACHE && key.startsWith('fm-shell-')).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

const withTimeout = (promise, ms) => Promise.race([
  promise,
  new Promise((resolve) => setTimeout(() => resolve(null), ms)),
]);

/* تنبيه الصفحات المفتوحة لتنفيذ المزامنة السحابية؛ المزامنة نفسها تبقى في app.js
   لأنها تحتاج IndexedDB وجلسة Supabase. */
async function notifyClientsToSync() {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  await Promise.all(clients.map((client) => client.postMessage({ type: 'diesel-sync-now' })));
}

self.addEventListener('sync', (event) => {
  if (event.tag !== 'diesel-sync') return;
  event.waitUntil(notifyClientsToSync());
});

self.addEventListener('periodicsync', (event) => {
  if (event.tag !== 'diesel-sync-periodic') return;
  event.waitUntil(notifyClientsToSync());
});

async function networkFirst(request, cache, fallbackKey) {
  try {
    const fresh = await withTimeout(fetch(request), 2500);
    if (fresh && (fresh.ok || fresh.type === 'opaque')) {
      cache.put(request, fresh.clone()).catch(() => {});
      return fresh;
    }
  } catch (error) {
    /* الشبكة غير متاحة — نكمل من الكاش */
  }
  const cached = (await cache.match(request)) || (fallbackKey ? await cache.match(fallbackKey) : null);
  return cached || Response.error();
}

async function cacheFirst(request, cache, revalidate = true) {
  const cached = await cache.match(request);
  if (cached) {
    if (revalidate) {
      fetch(request)
        .then((fresh) => (fresh && (fresh.ok || fresh.type === 'opaque') ? cache.put(request, fresh.clone()) : null))
        .catch(() => {});
    }
    return cached;
  }
  try {
    const fresh = await fetch(request);
    if (fresh && (fresh.ok || fresh.type === 'opaque')) cache.put(request, fresh.clone()).catch(() => {});
    return fresh;
  } catch (error) {
    return Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const sameOrigin = url.origin === self.location.origin;
  const fontHost = /(^|\.)(fonts\.googleapis\.com|fonts\.gstatic\.com)$/.test(url.hostname);
  if (!sameOrigin && !fontHost) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const isVendor = sameOrigin && VENDOR_PATH.test(url.pathname);
    if (request.mode === 'navigate') return networkFirst(request, cache, './index.html');
    if (sameOrigin && NETWORK_FIRST.test(url.pathname) && !isVendor) return networkFirst(request, cache);
    return cacheFirst(request, cache, !isVendor);
  })());
});
