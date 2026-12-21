import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import stations from '../src/stations.json';
import { recognizer, subscribeLive } from './liveTrack';

const station = stations.find(item => item.id === 'radio-pro-b-romania')!;
const song = { artist: 'Artist', title: 'Piesa' };
const recognized = { ...song, source: 'shazam' };
const noMatch = { source: 'shazam', matched: false, missId: 'capture-1' };
const missHeaders = { 'X-Recognition-Miss': noMatch.missId };
const cache = vi.hoisted(() => ({ get: vi.fn(), waitUntil: vi.fn() }));
vi.mock('@vercel/functions', () => ({
  waitUntil: cache.waitUntil,
  getCache(options: { namespace: string }) {
    if (options.namespace !== 'recognition-v1') throw new Error('Must match api/identify.py');
    return cache;
  },
}));

const radio = vi.hoisted(() => ({
  stop: vi.fn(),
  send: (_song: typeof song | null) => {},
}));
vi.mock('./nowPlaying.js', () => ({
  subscribe: vi.fn((_station, send) => {
    radio.send = send;
    return radio.stop;
  }),
}));

beforeEach(() => {
  vi.useFakeTimers();
  radio.stop.mockClear();
  cache.waitUntil.mockClear();
  cache.get.mockReset().mockResolvedValue(null);
  vi.stubEnv('VERCEL', '');
  vi.spyOn(Math, 'random').mockReturnValue(0);
});

afterEach(async () => {
  // Idle channels retire at the original retry deadline, even without listeners.
  await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const match = () => Response.json(song, { headers: { 'Retry-After': '8' } });

const shared = (remaining: number) => ({ song, captureId: 'original', expiresAt: Date.now() + remaining });

it('replays the remaining 90s across a capture in progress and a cooldown, without a new lookup', async () => {
  const display = shared(95_000);
  const response = (status: number, retry: number) => Response.json({ song: status === 200 ? song : null, display }, {
    status, headers: { 'X-Recognition-Display': '1', 'Retry-After': String(retry) },
  });
  let resolve!: (response: Response) => void;
  const identify = vi.fn().mockResolvedValueOnce(response(200, 18))
    .mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }));
  const mobile = vi.fn(), desktop = vi.fn(), late = vi.fn();
  const stop = subscribeLive(station, mobile, identify);
  await advance(5000);
  expect(mobile).toHaveBeenCalledWith({ ...recognized, captureId: 'original', validForMs: 15_000, displayForMs: 90_000 });
  await advance(19_000);
  const leave = subscribeLive(station, desktop, identify);
  expect(desktop).toHaveBeenCalledWith({ ...recognized, captureId: 'original', validForMs: 0, displayForMs: 71_000 });
  resolve(response(429, 120));
  await advance(70_000);
  const quit = subscribeLive(station, late, identify);
  expect(late).toHaveBeenCalledWith({ ...recognized, captureId: 'original', validForMs: 0, displayForMs: 1000 });
  await advance(1000);
  const expired = vi.fn();
  const close = subscribeLive(station, expired, identify);
  expect(expired).not.toHaveBeenCalled();
  expect(mobile).toHaveBeenCalledOnce();
  expect(desktop).toHaveBeenCalledOnce();
  expect(identify).toHaveBeenCalledTimes(2);
  stop(); leave(); quit(); close();
});

it('shares the first missed capture with late listeners and propagates an explicit clear', async () => {
  vi.stubEnv('VERCEL', '1');
  const now = Date.now() / 1000;
  const display = shared(70_000);
  const missed = { ...display, firstMissId: 'capture-1' };
  cache.get.mockResolvedValueOnce({ status: '200 OK', until: now - 5, nextAt: now + 1, song, display })
    .mockResolvedValueOnce({ status: '202 Accepted', until: now + 23, display })
    .mockResolvedValueOnce({ status: '200 OK', until: now + 6, song: null, display: missed, missId: 'capture-1' })
    .mockResolvedValueOnce({ status: '429 Too Many Requests', until: now + 30, display: missed })
    .mockResolvedValueOnce({ status: '200 OK', until: now + 38, song: null, missId: 'two',
      display: { cleared: true, expiresAt: display.expiresAt, missId: 'two' } });
  const mobile = vi.fn(), desktop = vi.fn(), identify = Object.assign(vi.fn(), { snapshot: vi.fn() });
  const stop = subscribeLive(station, mobile, identify);
  await advance(8000);
  expect(mobile.mock.calls).toEqual([
    [{ ...recognized, captureId: 'original', validForMs: 0, displayForMs: 70_000 }], [noMatch],
  ]);
  const leave = subscribeLive(station, desktop, identify);
  expect(desktop).toHaveBeenCalledWith({ ...recognized, captureId: 'original', firstMissId: 'capture-1',
    validForMs: 0, displayForMs: 62_000 });
  await advance(24_000);
  for (const listener of [mobile, desktop]) {
    expect(listener).toHaveBeenLastCalledWith({ ...noMatch, missId: 'two', cleared: true });
  }
  expect(identify.snapshot).not.toHaveBeenCalled();
  expect(identify).not.toHaveBeenCalled();
  stop(); leave();
});

it('makes one read-only request on a cold channel, without delaying grace or exposing Redis to clients', async () => {
  vi.stubEnv('COJI_IDENTIFY_SECRET', 'a'.repeat(64));
  vi.stubEnv('VERCEL', '1');
  vi.stubEnv('VERCEL_URL', 'build.example.com');
  vi.stubEnv('REDIS_URL', 'rediss://private.example.com');
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(shared(43_000))).mockResolvedValueOnce(match());
  vi.stubGlobal('fetch', fetch);
  const first = vi.fn(), second = vi.fn();
  const a = subscribeLive(station, first, recognizer());
  const b = subscribeLive(station, second, recognizer());
  await advance(4999);
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0][1].headers.get('X-Recognition-Mode')).toBe('snapshot');
  expect(fetch.mock.calls[0][1].body).toBeUndefined();
  for (const listener of [first, second]) {
    expect(listener).toHaveBeenCalledExactlyOnceWith({ ...recognized, captureId: 'original', displayForMs: 43_000, validForMs: 0 });
  }
  await advance(1);
  expect(fetch.mock.calls[1][1].headers.get('X-Recognition-Mode')).toBe('state');
  a(); b();
});

it('ignores a late Redis read after broadcaster metadata arrived', async () => {
  let resolve!: (response: Response) => void;
  const snapshot = vi.fn(() => new Promise<Response>(done => { resolve = done; }));
  const identify = Object.assign(vi.fn(), { snapshot });
  const listener = vi.fn();
  const stop = subscribeLive(station, listener, identify);
  await advance(1);
  radio.send(song);
  resolve(Response.json(shared(30_000)));
  await advance(6000);
  expect(listener).toHaveBeenCalledExactlyOnceWith(song);
  expect(identify).not.toHaveBeenCalled();
  stop();
});

it('skips a new lookup on a short visit and instantly replays a warm regional match', async () => {
  vi.stubEnv('VERCEL', '1');
  const listener = vi.fn(), identify = vi.fn();
  const stop = subscribeLive(station, listener, identify);
  await advance(2000);
  stop();
  await advance(5000);
  expect(identify).not.toHaveBeenCalled();
  cache.get.mockResolvedValueOnce({
    status: '200 OK', song, captureId: 'original', until: Date.now() / 1000 + 1,
  });
  const leave = subscribeLive(station, listener, identify);
  await advance(0);
  expect(listener).toHaveBeenCalledExactlyOnceWith({ ...recognized, captureId: 'original', validForMs: 1000 });
  await advance(4999);
  leave();
  expect(identify).not.toHaveBeenCalled();
});

it('holds one active lookup across repeated departures and stops when the result expires', async () => {
  vi.stubEnv('VERCEL', '1');
  const original = vi.fn(), returning = vi.fn(), nextLookup = vi.fn();
  let resolve!: (response: Response) => void;
  const identify = vi.fn(() => new Promise<Response>(done => { resolve = done; }));
  const first = subscribeLive(station, original, identify);
  await advance(5000);
  first();
  await advance(2000);
  const second = subscribeLive(station, returning, nextLookup);
  await advance(6000);
  second();
  resolve(Response.json(song, { headers: { 'Retry-After': '8', 'X-Recognition-Id': 'one' } }));
  await advance(2000);
  expect(original).not.toHaveBeenCalled();
  expect(returning).not.toHaveBeenCalled();
  const third = subscribeLive(station, returning, nextLookup);
  expect(returning).toHaveBeenCalledExactlyOnceWith({ ...recognized, captureId: 'one', validForMs: 6000 });
  third();
  await advance(60_000);
  expect(cache.waitUntil).toHaveBeenCalledOnce();
  expect(identify).toHaveBeenCalledOnce();
  expect(nextLookup).not.toHaveBeenCalled();
  expect(radio.stop).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps a rate limit across a disconnect and resumes only at the original deadline', async () => {
  const identify = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '60' } }))
    .mockResolvedValueOnce(match());
  const first = subscribeLive(station, vi.fn(), identify);
  await advance(5000);
  first();
  await advance(2000);
  const listener = vi.fn();
  const stop = subscribeLive(station, listener, identify);
  await advance(57_999);
  expect(identify).toHaveBeenCalledOnce();
  expect(listener).not.toHaveBeenCalled();
  await advance(1);
  expect(identify).toHaveBeenCalledTimes(2);
  expect(listener).toHaveBeenCalledExactlyOnceWith({ ...recognized, validForMs: 8000 });
  stop();
});

it('shares a single lookup per station, replays only the remaining cache time and stops on last close', async () => {
  const first = vi.fn(), second = vi.fn(), late = vi.fn();
  const identify = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 7000));
    return match();
  });
  const a = subscribeLive(station, first, identify);
  const b = subscribeLive(station, second, identify);
  await advance(4000);
  radio.send(null);
  await advance(999);
  expect(identify).not.toHaveBeenCalled();
  await advance(7001);
  expect(identify).toHaveBeenCalledTimes(1);
  for (const listener of [first, second]) {
    expect(listener).toHaveBeenLastCalledWith({ ...recognized, validForMs: 8000 });
  }
  await advance(3000);
  const c = subscribeLive(station, late, identify);
  expect(late).toHaveBeenCalledWith({ ...recognized, validForMs: 5000 });
  a();
  b();
  await advance(5000);
  expect(identify).toHaveBeenCalledTimes(2);
  expect(radio.stop).not.toHaveBeenCalled();
  const newcomer = vi.fn();
  const d = subscribeLive(station, newcomer, identify);
  expect(newcomer).not.toHaveBeenCalled();
  await advance(7000);
  expect(late).toHaveBeenCalledTimes(2);
  expect(newcomer).toHaveBeenCalledWith({ ...recognized, validForMs: 8000 });
  c();
  d();
  expect(radio.stop).toHaveBeenCalledOnce();
  await advance(60_000);
  expect(identify).toHaveBeenCalledTimes(2);
});

it('prioritizes radio data, aborts an in-flight lookup and ignores its late response', async () => {
  const listener = vi.fn();
  let resolve!: (response: Response) => void;
  const identify = vi.fn((_station, _signal) => new Promise<Response>(done => { resolve = done; }));
  const stop = subscribeLive(station, listener, identify);
  await advance(1000);
  radio.send(song);
  await advance(15_000);
  expect(identify).not.toHaveBeenCalled();
  radio.send(null);
  await advance(5000);
  expect(identify).toHaveBeenCalledTimes(1);
  radio.send(song);
  expect(identify.mock.calls[0][1].aborted).toBe(true);
  resolve(match());
  await advance(30_000);
  expect(listener).toHaveBeenLastCalledWith(song);
  expect(identify).toHaveBeenCalledTimes(1);
  radio.send(null);
  await advance(5000);
  stop();
  expect(identify.mock.calls[1][1].aborted).toBe(false);
  resolve(match());
  await advance(60_000);
  expect(identify).toHaveBeenCalledTimes(2);
  expect(listener).toHaveBeenLastCalledWith(null);
});

it('publishes only completed captures and honours pending and cooldown responses', async () => {
  const listener = vi.fn();
  const identify = vi.fn()
    .mockResolvedValueOnce(match())
    .mockResolvedValueOnce(new Response(null, { status: 202, headers: { 'Retry-After': '4' } }))
    .mockResolvedValueOnce(Response.json(null, { headers: missHeaders }))
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '60' } }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ ...song, title: 'Nouă' }));
  const stop = subscribeLive(station, listener, identify);
  await advance(5000);
  radio.send(null);
  for (const [index, delay] of [8, 4, 15, 15, 60, 15].entries()) {
    await advance(delay * 1000 - 1);
    expect(identify).toHaveBeenCalledTimes(index + 1);
    expect(listener).toHaveBeenCalledTimes(index < 2 ? 1 : 2);
    if (index >= 2) expect(listener).toHaveBeenLastCalledWith(noMatch);
    await advance(1);
  }
  expect(listener).toHaveBeenLastCalledWith({ ...recognized, title: 'Nouă', validForMs: 15_000 });
  stop();
});

it('only calls a configured deployment and never forwards cookies to a different host', async () => {
  const token = 'a'.repeat(64);
  vi.stubEnv('COJI_IDENTIFY_SECRET', token);
  vi.stubEnv('VERCEL', '1');
  vi.stubEnv('VERCEL_ENV', 'preview');
  vi.stubEnv('VERCEL_URL', 'build.example.com');
  vi.stubEnv('VERCEL_BRANCH_URL', 'branch.example.com');
  const fetch = vi.fn().mockResolvedValue(match());
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  const cookies = 'personal=private; _vercel_jwt=test; other=other';
  await recognizer('untrusted.example', cookies)!(station, signal);
  expect(fetch.mock.calls[0][0]).toBe('https://build.example.com/api/identify?station=radio-pro-b-romania');
  expect(fetch.mock.calls[0][1].headers.has('cookie')).toBe(false);
  expect(fetch.mock.calls[0][1].headers.get('Authorization')).toBe('Bearer ' + token);
  await recognizer('branch.example.com', cookies)!(station, signal);
  const [url, options] = fetch.mock.calls[1];
  expect(url).toBe('https://branch.example.com/api/identify?station=radio-pro-b-romania');
  expect(options.headers.get('cookie')).toBe('_vercel_jwt=test');
  expect(options.headers.get('Authorization')).toBe('Bearer ' + token);
  expect(options.headers.has('X-Coji-Action')).toBe(false);
  expect(options).toMatchObject({ method: 'POST', redirect: 'error' });
});

it.each([undefined, '', '  ', 'short', 'a'.repeat(32) + ' b'])(
  'keeps radio metadata without starting recognition for invalid secret %s', async secret => {
    vi.stubEnv('COJI_IDENTIFY_SECRET', secret);
    vi.stubEnv('VERCEL', '1');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const listener = vi.fn();
    const stop = subscribeLive(station, listener, recognizer());
    radio.send(null);
    await advance(30_000);
    radio.send(song);
    expect(listener).toHaveBeenLastCalledWith(song);
    expect(cache.get).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    stop();
    expect(radio.stop).toHaveBeenCalledOnce();
  },
);

it('shares a pending Python capture and its result across eight listeners without invoking Python', async () => {
  vi.stubEnv('VERCEL', '1');
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  const now = Date.now() / 1000;
  cache.get.mockResolvedValueOnce({ status: '202 Accepted', owner: 'other', until: now + 26 })
    .mockResolvedValueOnce({ status: '200 OK', song, until: now + 15 });
  const identify = vi.fn(async () => match());
  const listeners = Array.from({ length: 8 }, () => vi.fn());
  const stops = listeners.map(listener => subscribeLive(station, listener, identify));
  await advance(0);
  expect(cache.get).toHaveBeenCalledOnce();
  expect(cache.get).toHaveBeenCalledWith(station.id);
  await advance(2000);
  expect(cache.get).toHaveBeenCalledTimes(2);
  for (const listener of listeners) {
    expect(listener).toHaveBeenCalledExactlyOnceWith({ ...recognized, validForMs: 13_000 });
  }
  await advance(13_000);
  expect(identify).not.toHaveBeenCalled();
  await advance(1200);
  expect(identify).toHaveBeenCalledTimes(1);
  stops.forEach(stop => stop());
  const records = log.mock.calls.map(([message]) => message);
  expect(records.filter(line => line.includes('sse=join'))).toHaveLength(8);
  expect(records.filter(line => line.includes('sse=leave'))).toHaveLength(8);
  expect(records.at(-1)).toMatch(/listeners=0 sse=leave/);
  expect(new Set(records.map(line => line.split(' ')[1])).size).toBe(1);
  expect(records).toContainEqual(expect.stringContaining('listeners=8 cache=hit status=200 match=true track=' + JSON.stringify(song)));
  expect(records).toContainEqual(expect.stringContaining('listeners=8 python=start'));
});

it.each([
  ['429 Too Many Requests', 60],
  ['502 Bad Gateway', 15],
  ['200 OK', 8],
])('waits out a shared %s without polling Python and distinguishes unmatched samples from errors', async (status, seconds) => {
  vi.stubEnv('VERCEL', '1');
  const listener = vi.fn();
  const identify = vi.fn(async () => match());
  cache.get.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockImplementationOnce(async () =>
    ({ status, until: Date.now() / 1000 + seconds, song: null, missId: noMatch.missId }));
  const stop = subscribeLive(station, listener, identify);
  await advance(13_000 + seconds * 1000);
  expect(cache.get).toHaveBeenCalledTimes(3);
  expect(identify).toHaveBeenCalledOnce();
  if (status === '200 OK') expect(listener).toHaveBeenLastCalledWith(noMatch);
  else expect(listener).toHaveBeenCalledOnce();
  await advance(1200);
  expect(identify).toHaveBeenCalledTimes(2);
  stop();
});

it('waits for the next regional lookup without extending the replay window', async () => {
  vi.stubEnv('VERCEL', '1');
  const now = Date.now() / 1000;
  const record = { status: '200 OK', song, captureId: 'original', until: now + 3, nextAt: now + 23 };
  cache.get.mockResolvedValue(record);
  const identify = vi.fn(async () => match());
  const listener = vi.fn(), late = vi.fn();
  const leave = subscribeLive(station, listener, identify);
  await advance(0);
  expect(listener).toHaveBeenCalledExactlyOnceWith({ ...recognized, captureId: 'original', validForMs: 3000 });
  await advance(3100);
  const stop = subscribeLive(station, late, identify);
  await advance(21_099);
  expect(late).not.toHaveBeenCalled();
  expect(identify).not.toHaveBeenCalled();
  await advance(1);
  expect(late).toHaveBeenCalledExactlyOnceWith({ ...recognized, validForMs: 8000 });
  leave();
  stop();
});

it('waits out a regional pacing gap without replaying an expired miss', async () => {
  vi.stubEnv('VERCEL', '1');
  const now = Date.now() / 1000;
  cache.get.mockResolvedValueOnce({ status: '200 OK', until: now - 1, nextAt: now + 18,
    song: null, missId: 'expired' });
  const identify = vi.fn(async () => match()), listener = vi.fn();
  const stop = subscribeLive(station, listener, identify);
  await advance(17_999);
  expect(identify).not.toHaveBeenCalled();
  expect(listener).not.toHaveBeenCalled();
  await advance(1);
  expect(identify).toHaveBeenCalledOnce();
  stop();
});

it('respects the separate Python replay TTL and retry delay on the same connection', async () => {
  const identify = vi.fn().mockResolvedValueOnce(Response.json(song, {
    headers: { 'Retry-After': '25', 'X-Recognition-Valid-For-Ms': '1300' },
  })).mockResolvedValueOnce(match());
  const listener = vi.fn(), late = vi.fn();
  const leave = subscribeLive(station, listener, identify);
  await advance(5000);
  expect(listener).toHaveBeenCalledExactlyOnceWith({ ...recognized, validForMs: 1300 });
  await advance(1400);
  const stop = subscribeLive(station, late, identify);
  await advance(23_599);
  expect(late).not.toHaveBeenCalled();
  expect(identify).toHaveBeenCalledOnce();
  await advance(1);
  expect(late).toHaveBeenCalledExactlyOnceWith({ ...recognized, validForMs: 8000 });
  leave();
  stop();
});

it('falls back to Python when the regional record is expired, malformed or unavailable', async () => {
  vi.stubEnv('VERCEL', '1');
  cache.get.mockResolvedValueOnce({ status: '429 Too Many Requests', until: Date.now() / 1000 - 1 })
    .mockResolvedValueOnce({ status: '200 OK', until: Date.now() / 1000 + 14, song: {} })
    .mockRejectedValueOnce(new Error('unavailable'));
  const identify = vi.fn(async () => match());
  const stop = subscribeLive(station, vi.fn(), identify);
  await advance(21_000);
  expect(identify).toHaveBeenCalledTimes(3);
  stop();
});

it('ignores a late cache read when radio data returns or the last listener leaves', async () => {
  vi.stubEnv('VERCEL', '1');
  const listener = vi.fn(), identify = vi.fn();
  let resolve!: (value: unknown) => void;
  cache.get.mockImplementation(() => new Promise(done => { resolve = done; }));
  const stop = subscribeLive(station, listener, identify);
  await advance(5000);
  radio.send(song);
  resolve({ status: '200 OK', until: Date.now() / 1000 + 10, song });
  await advance(1);
  expect(listener).toHaveBeenCalledExactlyOnceWith(song);
  radio.send(null);
  await advance(5000);
  stop();
  resolve(null);
  await advance(30_000);
  expect(identify).not.toHaveBeenCalled();
  expect(cache.get).toHaveBeenCalledTimes(2);
});

it('staggers a cold start and lets the capture owner renew after a Python cache hit', async () => {
  vi.stubEnv('VERCEL', '1');
  vi.mocked(Math.random).mockReturnValue(0.5);
  const listener = vi.fn();
  const identify = vi.fn(async () => Response.json(song, {
    headers: { 'Retry-After': '8', 'X-Recognition-Cache': 'hit' },
  }));
  const stop = subscribeLive(station, listener, identify);
  await advance(5399);
  expect(cache.get).toHaveBeenCalledOnce();
  expect(identify).not.toHaveBeenCalled();
  await advance(1);
  expect(identify).toHaveBeenCalledOnce();
  expect(listener).toHaveBeenCalledExactlyOnceWith({ ...recognized, validForMs: 8000 });
  await advance(9599);
  expect(cache.get).toHaveBeenCalledTimes(2);
  cache.get.mockResolvedValueOnce({ status: '202 Accepted', until: Date.now() / 1000 + 26 });
  await advance(1);
  expect(cache.get).toHaveBeenCalledTimes(3);
  expect(identify).toHaveBeenCalledOnce();
  stop();
});

it('distinguishes Pro-B matches from empty samples and cooldowns in existing logs', async () => {
  vi.stubEnv('VERCEL', '1');
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  const headers = { 'X-Recognition-Cache': 'miss' };
  const identify = vi.fn()
    .mockResolvedValueOnce(Response.json({ ...song, privateField: 'do-not-log' }, { headers }))
    .mockResolvedValueOnce(Response.json(null, { headers: { ...headers, ...missHeaders } }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers }));
  const listener = vi.fn();
  const stop = subscribeLive(station, listener, identify);
  await advance(35_000);
  stop();
  const lines = log.mock.calls.map(([line]) => line);
  expect(lines).toContainEqual(expect.stringContaining('python=miss status=200 match=true track={"artist":"Artist","title":"Piesa"}'));
  expect(lines).toContainEqual(expect.stringMatching(/python=miss status=200 match=false$/));
  expect(lines).toContainEqual(expect.stringMatching(/python=miss status=429$/));
  expect(lines.join(' ')).not.toContain('do-not-log');
  expect(listener).toHaveBeenCalledTimes(2);
  expect(listener).toHaveBeenLastCalledWith(noMatch);
});

it('replays the same miss ID to a late listener and publishes the very next match', async () => {
  const identify = vi.fn()
    .mockResolvedValueOnce(match())
    .mockResolvedValueOnce(Response.json(null, { headers: { ...missHeaders, 'Retry-After': '4' } }))
    .mockResolvedValueOnce(Response.json({ ...song, title: 'Nouă' }));
  const first = vi.fn(), late = vi.fn();
  const a = subscribeLive(station, first, identify);
  await advance(13_000);
  expect(first).toHaveBeenLastCalledWith(noMatch);
  const b = subscribeLive(station, late, identify);
  expect(late).toHaveBeenCalledExactlyOnceWith(noMatch);
  await advance(4000);
  for (const listener of [first, late]) {
    expect(listener).toHaveBeenLastCalledWith({ ...recognized, title: 'Nouă', validForMs: 15_000 });
  }
  a();
  b();
});

it('also sends distinct missed captures on other stations until radio metadata returns', async () => {
  const other = stations.find(item => item.id === 'europa-fm')!;
  const identify = vi.fn().mockResolvedValueOnce(match())
    .mockResolvedValueOnce(Response.json(null, { headers: missHeaders }))
    .mockResolvedValueOnce(Response.json(null, { headers: { 'X-Recognition-Miss': 'capture-2' } }));
  const listener = vi.fn();
  const stop = subscribeLive(other, listener, identify);
  await advance(28_000);
  expect(listener.mock.calls).toEqual([
    [{ ...recognized, validForMs: 8000 }], [noMatch], [{ ...noMatch, missId: 'capture-2' }],
  ]);
  radio.send(song);
  await advance(30_000);
  expect(listener).toHaveBeenLastCalledWith(song);
  expect(identify).toHaveBeenCalledTimes(3);
  stop();
});
