/* Kart Kokpiti — service worker: ana ekrana eklenince çevrimdışı açılabilsin diye.
   Ağ öncelikli: internet varken her istek sunucudan gelir (bayat sürüm görünmez), yalnızca ağ yoksa son kopya kullanılır.
   Firebase / Google API istekleri (giriş, Firestore) hiç önbelleğe alınmaz. */
const CACHE = "kk-v1";
const SHELL = ["./", "index.html", "manifest.webmanifest", "assets/logo.svg", "assets/icon-192.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const same = url.origin === self.location.origin;
  // yalnızca kendi dosyalarımız + yazı tipi ve Firebase SDK dosyaları (gstatic); API çağrıları dokunulmadan geçer
  if (!same && !/^(fonts\.googleapis\.com|fonts\.gstatic\.com|www\.gstatic\.com)$/.test(url.hostname)) return;
  e.respondWith(
    fetch(req).then(res => {
      if (res && (res.ok || res.type === "opaque")) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req).then(hit => hit || (req.mode === "navigate" ? caches.match("index.html") : Response.error())))
  );
});
