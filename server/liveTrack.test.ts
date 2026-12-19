import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import stations from '../src/stations.json';
import { recognizer, subscribeLive } from './liveTrack';

const station = stations.find(item => item.id === 'radio-pro-b-romania')!;
const song = { artist: 'Artist', title: 'Piesa' };
const recognized = { ...song, source: 'shazam' };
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
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const match = () => Response.json(song, { headers: { 'Retry-After': '8' } });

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

it('honours pending and cooldown responses without clearing a match or overlapping captures', async () => {
  const listener = vi.fn();
  const identify = vi.fn()
    .mockResolvedValueOnce(match())
    .mockResolvedValueOnce(new Response(null, { status: 202, headers: { 'Retry-After': '4' } }))
    .mockResolvedValueOnce(Response.json(null))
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
    expect(listener).toHaveBeenCalledTimes(1);
    await advance(1);
  }
  expect(listener).toHaveBeenLastCalledWith({ ...recognized, title: 'Nouă', validForMs: 15_000 });
  stop();
});

it('only calls a configured deployment and never forwards cookies to a different host', async () => {
  vi.stubEnv('VERCEL', '1');
  vi.stubEnv('VERCEL_ENV', 'preview');
  vi.stubEnv('VERCEL_URL', 'build.example.com');
  vi.stubEnv('VERCEL_BRANCH_URL', 'branch.example.com');
  const fetch = vi.fn().mockResolvedValue(match());
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  const cookies = 'personal=private; _vercel_jwt=test; other=other';
  await recognizer('untrusted.example', cookies)(station, signal);
  expect(fetch.mock.calls[0][0]).toBe('https://build.example.com/api/identify?station=radio-pro-b-romania');
  expect(fetch.mock.calls[0][1].headers.has('cookie')).toBe(false);
  await recognizer('branch.example.com', cookies)(station, signal);
  const [url, options] = fetch.mock.calls[1];
  expect(url).toBe('https://branch.example.com/api/identify?station=radio-pro-b-romania');
  expect(options.headers.get('cookie')).toBe('_vercel_jwt=test');
  expect(options.headers.get('X-Coji-Action')).toBe('identify');
  expect(options).toMatchObject({ method: 'POST', redirect: 'error' });
});
