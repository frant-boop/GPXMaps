const APP_CACHE = 'ridgeline-shell-v3';
const TILE_CACHE = 'ridgeline-tiles-v1';

const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './app.js',
  './modules/db.js',
  './modules/gpx.js',
  './modules/tiles.js',
  './modules/map-engine.js',
  './modules/elevation.js',
  './sample/catbells-loop.gpx',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon-32.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(APP_CACHE).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== APP_CACHE && key !== TILE_CACHE)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function isTileRequest(url) {
  return (
    /\/tile[s]?\//i.test(url.pathname) ||
    /\/\d+\/\d+\/\d+(\.(png|jpg|jpeg|webp))?(\?.*)?$/i.test(url.pathname + url.search) ||
    url.hostname.includes('opentopomap.org') ||
    url.hostname.includes('openstreetmap.org') ||
    url.hostname.includes('openstreetmap.fr')
  );
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // App shell: same-origin cache-first, falling back to network
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.open(APP_CACHE).then(async (cache) => {
        const cached = await cache.match(request, { ignoreSearch: true });
        if (cached) {
          // Silently refresh in background when online (except during explicit offline simulation handled in client)
          fetch(request)
            .then((res) => {
              if (res && res.ok) cache.put(request, res.clone());
            })
            .catch(() => {});
          return cached;
        }
        try {
          const networkRes = await fetch(request);
          if (networkRes && networkRes.ok) {
            cache.put(request, networkRes.clone());
          }
          return networkRes;
        } catch {
          if (request.mode === 'navigate') {
            return cache.match('./index.html');
          }
          return new Response('Offline', { status: 503, statusText: 'Offline' });
        }
      })
    );
    return;
  }

  // External map tiles: check TILE_CACHE first, otherwise fetch and opportunistically cache
  if (isTileRequest(url)) {
    event.respondWith(
      caches.open(TILE_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
          const networkRes = await fetch(request, { mode: 'cors' });
          if (networkRes && (networkRes.ok || networkRes.type === 'opaque')) {
            cache.put(request, networkRes.clone());
          }
          return networkRes;
        } catch {
          return new Response('Tile unavailable offline', { status: 504 });
        }
      })
    );
  }
});
