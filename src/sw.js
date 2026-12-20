import { streamWithTitles } from './js/icyStream';

// Service Worker — app shell + offline support
// Bump APP_CACHE version when static files change to force re-cache.
// Bump SOUND_CACHE version when sound files change.

const APP_CACHE_NAME = 'radio-app-v28-shazam-test-2';
const CACHE_NAME = 'radio-images-v3';
const SOUND_CACHE_NAME = 'radio-sounds-v2';
const MAX_CACHED_IMAGES = 30;

// App shell — everything needed to render the page offline.
// CSS is inlined into index.html at build time; all app JS is bundled
// into js/index.js (stable, hash-free names — see vite.config.js).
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
];

const PRECACHE_SOUNDS = [
  './sounds/loading-low.mp3',
  './sounds/error-low.mp3',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([
      (async () => {
        const cache = await caches.open(APP_CACHE_NAME);
        for (const url of APP_SHELL) {
          try { await cache.add(url); } catch (_) { /* individual failure won't block install */ }
        }
      })(),
      (async () => {
        const cache = await caches.open(SOUND_CACHE_NAME);
        for (const url of PRECACHE_SOUNDS) {
          try { await cache.add(url); } catch (_) { /* individual failure won't block install */ }
        }
      })(),
    ])
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Clean old caches from previous versions
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter(k => k.startsWith('radio-') && k !== APP_CACHE_NAME && k !== CACHE_NAME && k !== SOUND_CACHE_NAME)
          .map(k => caches.delete(k))
      );
      await self.clients.claim();
    })()
  );
});

// Trim cache to prevent unbounded growth (FIFO: oldest entries evicted first)
async function trimCache() {
  const cache = await caches.open(CACHE_NAME);
  const keys = await cache.keys();
  if (keys.length > MAX_CACHED_IMAGES) {
    await Promise.all(keys.slice(0, keys.length - MAX_CACHED_IMAGES).map(k => cache.delete(k)));
  }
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
  const reqUrl = new URL(url, self.location.origin);

  const job = pending.get(event.clientId);
  if (job?.url === url && event.request.destination === 'audio') {
    pending.delete(event.clientId);
    event.respondWith(streamWithTitles(event.request, job.port));
    return;
  }

  // Live metadata must never be restored from an offline app shell.
  if (reqUrl.origin === self.location.origin && reqUrl.pathname.startsWith('/api/')) return;

  // Sound files — cache-first (pre-cached at install, same-origin /sounds/ only)
  if (
    event.request.method === 'GET' &&
    reqUrl.origin === self.location.origin &&
    reqUrl.pathname.startsWith('/sounds/') &&
    reqUrl.pathname.endsWith('.mp3')
  ) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SOUND_CACHE_NAME);
        const cached = await cache.match(event.request);
        if (cached) return cached;
        try {
          const response = await fetch(event.request);
          if (response.ok) await cache.put(event.request, response.clone());
          return response;
        } catch (_) {
          return new Response('', { status: 503, statusText: 'Offline' });
        }
      })()
    );
    return;
  }

  // App shell — network-first, fallback to cache for offline
  if (
    event.request.method === 'GET' &&
    reqUrl.origin === self.location.origin &&
    !reqUrl.pathname.startsWith('/sounds/')
  ) {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(event.request);
          if (response.ok) {
            const cache = await caches.open(APP_CACHE_NAME);
            await cache.put(event.request, response.clone());
          }
          return response;
        } catch (_) {
          const cached = await caches.match(event.request);
          return cached || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
        }
      })()
    );
    return;
  }

  if (!url.includes('res.cloudinary.com') || event.request.method !== 'GET') return;

  event.respondWith(
    (async () => {
      try {
        const response = await fetch(event.request);

        if (response.ok || response.type === 'opaque') {
          const clone = response.clone();
          event.waitUntil(
            (async () => {
              try {
                const cache = await caches.open(CACHE_NAME);
                await cache.put(event.request, clone);
                await trimCache();
              } catch (_) { /* swallow cache errors */ }
            })()
          );
        }

        return response;
      } catch (_) {
        const cached = await caches.match(event.request);
        return cached || Response.error();
      }
    })()
  );
});
