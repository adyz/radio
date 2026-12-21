import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import stations from '../src/stations.json';
import { recognizer, subscribeLive } from './liveTrack';
import { compareTracks } from './trackComparison';

const station = stations.find(item => item.id === 'radio-pro-b-romania')!;
const song = { artist: 'Artist', title: 'Piesa' };
const recognized = { ...song, source: 'shazam' };
const noMatch = { source: 'shazam', matched: false, missId: 'capture-1' };
const missHeaders = { 'X-Recognition-Miss': noMatch.missId };
const cache = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@vercel/functions', () => ({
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
  cache.get.mockReset().mockResolvedValue(null);
  vi.stubEnv('VERCEL', '');
  vi.stubEnv('VERCEL_ENV', '');
  vi.stubEnv('COJI_COMPARE_TRACKS', '');
  vi.spyOn(Math, 'random').mockReturnValue(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const match = () => Response.json(song, { headers: { 'Retry-After': '8' } });

it('allows comparisons only on the experiment preview or explicit local runs', () => {
  vi.stubEnv('VERCEL', '1');
  vi.stubEnv('COJI_COMPARE_TRACKS', '1');
  vi.stubEnv('VERCEL_GIT_COMMIT_REF', 'codex/compare-radio-shazam');
  vi.stubEnv('VERCEL_ENV', 'production');
  expect(compareTracks()).toBe(false);
  vi.stubEnv('VERCEL_ENV', 'preview');
  expect(compareTracks()).toBe(true);
  vi.stubEnv('VERCEL_GIT_COMMIT_REF', 'master');
  expect(compareTracks()).toBe(false);
});

it('compares both sources independently and shares their latest results on one channel', async () => {
  vi.stubEnv('COJI_COMPARE_TRACKS', '1');
  const feed = { artist: 'Radio', title: 'From the station' };
  const identify = vi.fn().mockResolvedValueOnce(match())
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '60' } }));
  const first = vi.fn(), second = vi.fn();
  const a = subscribeLive(station, first, identify);
  radio.send(feed);
  expect(first.mock.calls).toEqual([[feed]]);
  await advance(0);
  expect(first.mock.calls).toEqual([[feed], [{ ...recognized, validForMs: 8000 }]]);
  await advance(1000);
  const b = subscribeLive(station, second, identify);
  expect(second.mock.calls).toEqual([[feed], [{ ...recognized, validForMs: 7000 }]]);
  radio.send(null);
  await advance(7000);
  expect(second).toHaveBeenLastCalledWith({ source: 'shazam', status: 'limited' });
  expect(identify).toHaveBeenCalledTimes(2);
  a();
  b();
  await advance(65_000);
  expect(identify).toHaveBeenCalledTimes(2);
  expect(radio.stop).toHaveBeenCalledOnce();
});

it('shows a cached recognition immediately in the preview and keeps it when the radio title arrives', async () => {
  vi.stubEnv('VERCEL', '1');
  vi.stubEnv('VERCEL_ENV', 'preview');
  vi.stubEnv('VERCEL_GIT_COMMIT_REF', 'codex/compare-radio-shazam');
  const measured = { ...song, timeskew: 0.048, frequencyskew: -0.003 };
  cache.get.mockResolvedValue({ status: '200 OK', song: measured, until: Date.now() / 1000 + 2 });
  const first = vi.fn(), late = vi.fn(), identify = vi.fn();
  const a = subscribeLive(station, first, identify);
  await advance(0);
  expect(first).toHaveBeenCalledWith({ ...measured, source: 'shazam', validForMs: 2000 });
  radio.send(song);
  expect(first).toHaveBeenLastCalledWith(song);
  await advance(500);
  const b = subscribeLive(station, late, identify);
  expect(late.mock.calls).toEqual([[song], [{ ...measured, source: 'shazam', validForMs: 1500 }]]);
  expect(identify).not.toHaveBeenCalled();
  a();
  b();
});

it('leaves measurements out of normal SSE events', async () => {
  const listener = vi.fn();
  const stop = subscribeLive(station, listener, async () =>
    Response.json({ ...song, timeskew: 0.04, frequencyskew: 0 }, { headers: { 'Retry-After': '8' } }));
  await advance(5000);
  expect(listener.mock.calls).toEqual([[{ ...recognized, validForMs: 8000 }]]);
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
  expect(identify.mock.calls[1][1].aborted).toBe(true);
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
  await advance(5000);
  expect(cache.get).toHaveBeenCalledOnce();
  expect(cache.get).toHaveBeenCalledWith(station.id);
  await advance(4000);
  expect(cache.get).toHaveBeenCalledTimes(2);
  for (const listener of listeners) {
    expect(listener).toHaveBeenCalledExactlyOnceWith({ ...recognized, validForMs: 6000 });
  }
  await advance(6000);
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
  cache.get.mockResolvedValueOnce(null).mockImplementationOnce(async () =>
    ({ status, until: Date.now() / 1000 + seconds, song: null, missId: noMatch.missId }));
  const stop = subscribeLive(station, listener, identify);
  await advance(13_000 + seconds * 1000);
  expect(cache.get).toHaveBeenCalledTimes(2);
  expect(identify).toHaveBeenCalledOnce();
  if (status === '200 OK') expect(listener).toHaveBeenLastCalledWith(noMatch);
  else expect(listener).toHaveBeenCalledOnce();
  await advance(1200);
  expect(identify).toHaveBeenCalledTimes(2);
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
  expect(cache.get).not.toHaveBeenCalled();
  await advance(1);
  expect(identify).toHaveBeenCalledOnce();
  expect(listener).toHaveBeenCalledExactlyOnceWith({ ...recognized, validForMs: 8000 });
  await advance(9599);
  expect(cache.get).toHaveBeenCalledOnce();
  cache.get.mockResolvedValueOnce({ status: '202 Accepted', until: Date.now() / 1000 + 26 });
  await advance(1);
  expect(cache.get).toHaveBeenCalledTimes(2);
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
