const CACHE_PREFIX = 'sweepstakes-';
const CACHE_NAME = `${CACHE_PREFIX}v2`;
const SCOPE = self.registration.scope;
const OFFLINE_FILES = [
  './',
  'styles.css',
  'app.js',
  'manifest.webmanifest',
  'favicon.svg',
  'og-image.svg',
  'data/lotteries.json'
];

function cacheKeyFor(request) {
  if (request.method !== 'GET' || !request.url.startsWith(SCOPE)) return null;
  const url = new URL(request.url);
  const address = url.origin + url.pathname;
  return address === `${SCOPE}index.html` ? SCOPE : address;
}

async function precacheOfflineFiles() {
  const cache = await caches.open(CACHE_NAME);
  await cache.addAll(OFFLINE_FILES.map((file) => new Request(new URL(file, SCOPE), { cache: 'reload' })));
}

async function deleteOldSiteCaches() {
  const names = await caches.keys();
  await Promise.all(names
    .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
    .map((name) => caches.delete(name)));
}

async function storeCopy(key, response) {
  const cache = await caches.open(CACHE_NAME);
  await cache.put(key, response);
}

async function readCopy(key) {
  const cache = await caches.open(CACHE_NAME);
  return cache.match(key);
}

async function networkFirst(event, key) {
  try {
    const fresh = await fetch(event.request, { cache: 'no-cache' });
    if (fresh.status === 200 && !fresh.redirected) {
      event.waitUntil(storeCopy(key, fresh.clone()).catch(() => undefined));
    }
    if (fresh.status >= 500) return (await readCopy(key)) || fresh;
    return fresh;
  } catch (error) {
    const offlineCopy = await readCopy(key);
    if (offlineCopy) return offlineCopy;
    throw error;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(precacheOfflineFiles().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(deleteOldSiteCaches().then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const key = cacheKeyFor(event.request);
  if (key) event.respondWith(networkFirst(event, key));
});
