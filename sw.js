const CACHE = "hjs-shell-v13";
const SHELL = ["/", "/index.html", "/styles.css", "/app.js", "/storage.js", "/audio-worklet.js", "/vendor/jsnes.min.js", "/manifest.webmanifest", "/games/catalog.json", "/icons/icon.svg", "/icons/icon-192.png", "/icons/icon-512.png", "/icons/apple-touch-icon.png", "/covers/cover01.png", "/covers/cover02.png", "/covers/cover03.png", "/covers/cover04.png"];
self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // ROM binaries are copied into IndexedDB by the app, never cached by this service worker.
  if (url.origin !== self.location.origin || (url.pathname.startsWith("/games/") && url.pathname !== "/games/catalog.json") || url.pathname.startsWith("/rom/") || url.pathname.startsWith("/api/")) return;
  if (url.pathname === "/games/catalog.json") {
    event.respondWith(fetch(req).then(res => {
      if (res.ok) { const clone = res.clone(); caches.open(CACHE).then(cache => cache.put(req, clone)); }
      return res;
    }).catch(() => caches.match(req)));
    return;
  }
  event.respondWith(caches.match(req).then(cached => cached || fetch(req).then(res => {
    if (res.ok && (url.pathname === "/" || SHELL.includes(url.pathname))) {
      const clone = res.clone(); caches.open(CACHE).then(cache => cache.put(req, clone));
    }
    return res;
  }).catch(() => req.mode === "navigate" ? caches.match("/index.html") : Response.error())));
});
