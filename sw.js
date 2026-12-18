// Offline support: caches the whole app on first visit, then serves it without network.
const CACHE = 'gajju-pdf-e6d1c75ae3';
const FILES = [
"./",
"CGATS001Compat-v2-micro.icc",
"FoxitDingbats.pfb",
"FoxitFixed.pfb",
"FoxitFixedBold.pfb",
"FoxitFixedBoldItalic.pfb",
"FoxitFixedItalic.pfb",
"FoxitSerif.pfb",
"FoxitSerifBold.pfb",
"FoxitSerifBoldItalic.pfb",
"FoxitSerifItalic.pfb",
"FoxitSymbol.pfb",
"LiberationSans-Bold.ttf",
"LiberationSans-BoldItalic.ttf",
"LiberationSans-Italic.ttf",
"LiberationSans-Regular.ttf",
"annot.js",
"app.css",
"app.js",
"apple-touch-icon.png",
"icon-192.png",
"icon-512.png",
"index.html",
"jbig2.wasm",
"jbig2_nowasm_fallback.js",
"manifest.webmanifest",
"maskable-512.png",
"openjpeg.wasm",
"openjpeg_nowasm_fallback.js",
"ops.js",
"pdf-lib.min.js",
"pdf.min.mjs",
"pdf.worker.min.mjs",
"qcms_bg.wasm",
"store.js",
"view.js"
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.match(req, { ignoreSearch: true }).then(hit => {
    if (hit) return hit;
    if (req.mode === 'navigate') return caches.match('./');
    return fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    });
  }));
});
