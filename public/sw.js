const CACHE_NAME = 'vndr-pwa-v2';
const CORE_ASSETS = [
  '/apple-touch-icon.png',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/favicon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_ASSETS).catch(() => undefined))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.map((key) => {
            if (key !== CACHE_NAME) {
              return caches.delete(key);
            }
            return Promise.resolve();
          })
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!req || req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  // Strictly ignore cross-origin requests, APIs, and Firebase Auth helpers
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/__/auth') ||
    url.pathname.startsWith('/__/firebase') ||
    url.pathname === '/firebase-applet-config.json' ||
    url.pathname === '/manifest.webmanifest'
  ) {
    return;
  }

  // Network-first for HTML navigation so users always get fresh store content
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() =>
        caches.match(req).then(
          (cached) =>
            cached ||
            new Response(
              '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>متجر فندر</title><style>body{font-family:system-ui,-apple-system,sans-serif;background:#f6f7f4;color:#0f2419;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center}.card{background:#fff;border:1px solid #dfe5de;border-radius:18px;padding:28px 22px;max-width:360px;box-shadow:0 12px 28px -18px rgba(0,0,0,.2)}button{margin-top:16px;padding:10px 20px;border-radius:10px;border:0;background:#0f2419;color:#f5c84c;font-weight:700;cursor:pointer}</style></head><body><div class="card"><h2 style="margin:0 0 8px">لا يوجد اتصال بالإنترنت</h2><p style="margin:0;color:#4c5c53;font-size:14px">يرجى التحقق من الاتصال ثم إعادة المحاولة لتصفح منتجات متجر فندر.</p><button onclick="location.reload()">إعادة المحاولة</button></div></body></html>',
              { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
            )
        )
      )
    );
    return;
  }

  // Cache-first for static PWA icons and manifest
  if (CORE_ASSETS.includes(url.pathname)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const net = fetch(req)
          .then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
            }
            return res;
          })
          .catch(() => cached);
        return cached || net;
      })
    );
  }
});
