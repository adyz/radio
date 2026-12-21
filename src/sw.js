import { streamWithTitles } from './js/icyStream';

// Service Worker — app shell + offline support
// Bump APP_CACHE version when static files change to force re-cache.
// Bump SOUND_CACHE version when sound files change.

const APP_CACHE_NAME = 'radio-app-v33';
const IMAGE_CACHE_NAME = 'radio-images-v3';
const SOUND_CACHE_NAME = 'radio-sounds-v3';
const MAX_CACHED_IMAGES = 30;

// App shell — everything needed to render the page offline.
// CSS is inlined into index.html at build time; all app JS is bundled
// into js/index.js (stable, hash-free names — see vite.config.js).
const absoluteUrl = path => new URL(path, self.location.href).href;
const APP_SHELL = [
  './',
  './index.html',
  './js/index.js',
  './js/keepAlive.js',
  './manifest.json',
  './favicon.ico',
  './images/favicon.svg',
  './images/favicon.png',
  './images/logo.png',
  './images/itunes-badge.png',
  './images/icons/icon-192x192.png',
  './images/icons/icon-512x512.png',
  './images/icons/maskable-192x192.png',
  './images/icons/maskable-512x512.png',
  './images/icons/mstile-150.png',
  './images/icons/safari-pinned-tab.svg',
].map(absoluteUrl);

const PRECACHE_SOUNDS = [
  './sounds/loading-low.mp3',
  './sounds/error-low.mp3',
].map(absoluteUrl);

async function precache(name, urls) {
  try {
    const cache = await caches.open(name);
    for (const url of urls) {
      try { await cache.add(url); } catch { /* Retry missing files on demand. */ }
    }
  } catch { /* Storage may be disabled. */ }
}

self.addEventListener('install', event => {
  // Let the old worker finish serving live ICY streams before activation.
  event.waitUntil(Promise.all([
    precache(APP_CACHE_NAME, APP_SHELL),
    precache(SOUND_CACHE_NAME, PRECACHE_SOUNDS),
  ]));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    try {
      const current = [APP_CACHE_NAME, IMAGE_CACHE_NAME, SOUND_CACHE_NAME];
      const keys = await caches.keys();
      await Promise.all(keys
        .filter(key => key.startsWith('radio-') && !current.includes(key))
        .map(key => caches.delete(key)));
    } catch { /* Cache maintenance must not prevent activation. */ }
    await self.clients.claim();
  })());
});

async function cached(name, url) {
  try {
    const cache = await caches.open(name);
    return await cache.match(url);
  } catch {
    return undefined;
  }
}

async function remember(name, url, response) {
  try {
    // Clone before the browser starts reading the network response.
    const copy = response.clone();
    const cache = await caches.open(name);
    await cache.put(url, copy);
    if (name === IMAGE_CACHE_NAME) {
      const keys = await cache.keys();
      const excess = keys.length - MAX_CACHED_IMAGES;
      if (excess > 0) await Promise.all(keys.slice(0, excess).map(key => cache.delete(key)));
    }
  } catch { /* A failed write must never replace a successful response. */ }
}

async function serve(event, name) {
  const { request } = event;
  const { url } = request;
  if (name === SOUND_CACHE_NAME) {
    const sound = await cached(name, url);
    if (sound) return sound;
  }

  let response;
  try {
    response = await fetch(request);
  } catch {
    const fallback = name !== SOUND_CACHE_NAME && await cached(name, url);
    return fallback || (name === IMAGE_CACHE_NAME
      ? Response.error()
      : new Response('Offline', { status: 503 }));
  }

  if (response.status === 200 || (name === IMAGE_CACHE_NAME && response.type === 'opaque')) {
    event.waitUntil(remember(name, url, response));
  }
  return response;
}

// Only the next matching audio request from this tab is eligible. A different
// player (or a previous session on the same station) has its own message port.
const pending = new Map();
self.addEventListener('message', event => {
  if (event.data?.type !== 'listen-icy' || !event.source?.id || !event.ports[0]) return;
  const id = event.source.id;
  const job = { url: event.data.url, port: event.ports[0] };
  pending.set(id, job);
  setTimeout(() => {
    if (pending.get(id) === job) pending.delete(id);
  }, 6000);
});

// Serve cached Cloudinary images, sound files, and app shell when offline
self.addEventListener('fetch', (event) => {
  const url = event.request.url;

  const job = pending.get(event.clientId);
  if (job?.url === url && event.request.destination === 'audio') {
    pending.delete(event.clientId);
    event.respondWith(streamWithTitles(event.request, job.port));
    return;
  }

  // Exact URLs keep the cache bounded and exclude API calls, downloads and
  // query variants. Only the two feedback sounds use a cache-first strategy.
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(url);
  if (APP_SHELL.includes(url)) {
    event.respondWith(serve(event, APP_CACHE_NAME));
  } else if (PRECACHE_SOUNDS.includes(url)) {
    event.respondWith(serve(event, SOUND_CACHE_NAME));
  } else if (reqUrl.origin === 'https://res.cloudinary.com' &&
             reqUrl.pathname.startsWith('/adrianf/image/upload/')) {
    event.respondWith(serve(event, IMAGE_CACHE_NAME));
  }
});
