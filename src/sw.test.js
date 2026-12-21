import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const origin = 'https://radio.example';
const poster = 'https://res.cloudinary.com/adrianf/image/upload/poster';
let handlers, cache;

beforeEach(async () => {
  vi.resetModules();
  handlers = {};
  cache = { match: vi.fn(), put: vi.fn(), keys: vi.fn().mockResolvedValue([]), delete: vi.fn() };
  vi.stubGlobal('caches', { open: vi.fn().mockResolvedValue(cache) });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('live')));
  vi.stubGlobal('self', {
    location: new URL('/sw.js', origin),
    skipWaiting: vi.fn(),
    addEventListener(type, handler) { handlers[type] = handler; },
  });
  await import('./sw.js');
});

afterEach(() => vi.unstubAllGlobals());

// The browser uses its normal network path when respondWith isn't called.
async function dispatch(path, method = 'GET') {
  const pending = [];
  let response;
  handlers.fetch({
    request: new Request(new URL(path, origin), { method }),
    respondWith(result) { response = result; },
    waitUntil(task) { pending.push(task); },
  });
  const result = await response;
  await Promise.all(pending);
  return result;
}

test('only handles exact shell and sound URLs and the configured Cloudinary origin', async () => {
  for (const url of [
    '/api/now-playing?station=kiss-fm', '/downloads/coji-radio-romania.apk',
    '/js/index.js?v=1', '/sounds/loading-low.mp3?version=1', '/sounds/test-tone.mp3',
    '/images/res.cloudinary.com', 'https://res.cloudinary.com.example/adrianf/image/upload/test',
    'https://res.cloudinary.com/other/image/upload/test', 'https://example.org/js/index.js',
  ]) {
    expect(await dispatch(url), url).toBeUndefined();
  }
  expect(await dispatch('/', 'POST')).toBeUndefined();
  expect(caches.open).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test.each(['/js/index.js', '/sounds/loading-low.mp3', poster])(
  'returns the network response for %s when cache writes fail', async url => {
    cache.put.mockRejectedValue(new Error('storage full'));
    const result = await dispatch(url);
    expect(cache.put).toHaveBeenCalledOnce();
    expect(result.status).toBe(200);
    expect(await result.text()).toBe('live');
  },
);

test('preloads the player and sounds without forcing an update during playback', async () => {
  cache.add = vi.fn();
  const pending = [];
  handlers.install({ waitUntil(task) { pending.push(task); } });
  await Promise.all(pending);
  expect(cache.add).toHaveBeenCalledWith(origin + '/js/index.js');
  expect(cache.add).toHaveBeenCalledWith(origin + '/sounds/loading-low.mp3');
  expect(self.skipWaiting).not.toHaveBeenCalled();
});

test('disabled storage does not prevent installation, activation or sound playback', async () => {
  caches.open.mockRejectedValue(new Error('disabled'));
  caches.keys = vi.fn().mockRejectedValue(new Error('disabled'));
  self.clients = { claim: vi.fn() };
  for (const type of ['install', 'activate']) {
    const pending = [];
    handlers[type]({ waitUntil(task) { pending.push(task); } });
    await Promise.all(pending);
  }
  expect(self.clients.claim).toHaveBeenCalledOnce();
  expect(await (await dispatch('/sounds/error-low.mp3')).text()).toBe('live');
});

test('uses the shell cache on network failure and never substitutes it for an HTTP error', async () => {
  cache.match.mockResolvedValue(new Response('saved'));
  fetch.mockResolvedValueOnce(new Response('', { status: 404 })).mockRejectedValueOnce(new Error('offline'));
  expect((await dispatch('/')).status).toBe(404);
  expect(cache.put).not.toHaveBeenCalled();
  expect(await (await dispatch('/')).text()).toBe('saved');
  expect(caches.open).toHaveBeenCalledWith(expect.stringMatching(/^radio-app-/));
});

test('evicts the oldest poster above the image limit', async () => {
  cache.keys.mockResolvedValue(Array.from({ length: 31 }, (_, i) => poster + i));
  await dispatch(poster);
  expect(cache.delete).toHaveBeenCalledExactlyOnceWith(poster + '0');
});
