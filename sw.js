// Speichert nur die App selbst für den Offline-Start. Notizen liegen in IndexedDB.
const V = 'united-suche-4';
const FILES = ['./', 'index.html', 'style.css', 'lib.js', 'app.js', 'ask.js', 'pdf.min.js', 'pdf.worker.min.js', 'manifest.webmanifest', 'icon.png',
  'roboto-mono-latin.woff2', 'roboto-mono-latin-ext.woff2', 'roboto-mono-greek.woff2'];
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open(V).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))); });
self.addEventListener('activate', e => e.waitUntil(caches.keys()
  .then(ks => Promise.all(ks.filter(k => k.startsWith('united-suche-') && k !== V).map(k => caches.delete(k))))
  .then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith(caches.open(V).then(async c => {
    const hit = await c.match(e.request, { ignoreSearch: true });
    const net = fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; });
    if (hit) { e.waitUntil(net.catch(() => {})); return hit; }
    return net;
  }));
});
