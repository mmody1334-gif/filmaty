const CACHE_NAME = "filmaty-shell-v3";
const IMG_CACHE_LIMIT = 150;
const PRECACHE_ASSETS = [
  "./",
  "./manifest.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(PRECACHE_ASSETS.map((asset) => cache.add(asset)))
    )
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith("filmaty-shell-") && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const path = url.pathname;
  if (
    path.includes("/api/") ||
    path.endsWith("/stream") ||
    path.endsWith("/watch") ||
    path.endsWith("/lab")
  ) {
    return;
  }

  // Network-first for HTML navigations; cache successful responses so offline mode works.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then(async (fresh) => {
          if (fresh && fresh.ok) {
            const cache = await caches.open(CACHE_NAME);
            cache.put(req, fresh.clone()).catch(() => {});
          }
          return fresh;
        })
        .catch(async () => {
          const cached = await caches.match(req);
          if (cached) return cached;
          return new Response(
            '<!doctype html><html lang="ar" dir="rtl"><body style="background:#141414;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;text-align:center"><div><h2>لا يوجد اتصال بالإنترنت</h2><p>تأكد من الشبكة ثم أعد المحاولة.</p></div></body></html>',
            { status: 503, headers: { "content-type": "text/html; charset=utf-8" } }
          );
        })
    );
    return;
  }

  // Stale-while-revalidate for manifest.json so updates propagate without cache busting.
  if (path.endsWith("/manifest.json")) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const hit = await cache.match(req);
        const netPromise = fetch(req)
          .then((fresh) => {
            if (fresh && fresh.ok) cache.put(req, fresh.clone()).catch(() => {});
            return fresh;
          })
          .catch(() => hit);
        return hit || netPromise;
      })
    );
    return;
  }

  // Cache-first for posters (/img/) and PWA icons (/icons/), capping poster entries.
  if (path.includes("/img/") || path.includes("/icons/")) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const fresh = await fetch(req);
        if (fresh && fresh.ok) {
          cache
            .put(req, fresh.clone())
            .then(async () => {
              if (path.includes("/img/")) {
                const keys = await cache.keys();
                const imgKeys = keys.filter((k) => new URL(k.url).pathname.includes("/img/"));
                for (let i = 0; i < imgKeys.length - IMG_CACHE_LIMIT; i++) {
                  await cache.delete(imgKeys[i]);
                }
              }
            })
            .catch(() => {});
        }
        return fresh;
      })
    );
  }
});
