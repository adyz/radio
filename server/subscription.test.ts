import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import nowPlaying from '../api/now-playing';

const testSecret = 'a'.repeat(64);

beforeEach(() => {
  vi.stubEnv('COJI_IDENTIFY_SECRET', testSecret);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function open(headers = { accept: 'text/event-stream' }, station = 'europa-fm') {
  const request = Object.assign(new EventEmitter(), {
    method: 'GET', url: '/api/now-playing?station=' + station, headers,
  });
  const response = Object.assign(new EventEmitter(), {
    setHeader: vi.fn(), writeHead: vi.fn().mockReturnThis(), write: vi.fn(), end: vi.fn(),
  });
  const done = nowPlaying(request as IncomingMessage, response as unknown as ServerResponse);
  return { request, response, done };
}

it('keeps the SSE connection alive and ends before the Vercel timeout', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(Response.json({ songs: [{ artist: 'A', track: 'B' }] }));
  vi.stubGlobal('fetch', fetch);
  const { response, done } = open();
  await vi.advanceTimersByTimeAsync(25_000);
  expect(response.setHeader).toHaveBeenCalledWith('Content-Type', 'text/event-stream; charset=utf-8');
  expect(response.write).toHaveBeenCalledWith('data: {"artist":"A","title":"B"}\n\n');
  expect(response.write).toHaveBeenCalledWith(': keep-alive\n\n');
  await vi.advanceTimersByTimeAsync(259_999);
  expect(response.end).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await done;
  expect(response.end).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('uses the ICY connection during the grace period and sends only the latest audio after it fills', async () => {
  vi.useFakeTimers();
  vi.stubEnv('VERCEL', '');
  const station = 'radio-pro-b-romania';
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const samples: Uint8Array[] = [];
  const fetch = vi.fn(async (url: string, options: RequestInit) => {
    if (new URL(url).pathname === '/api/identify') {
      expect(new Headers(options.headers).get('content-type')).toBe('audio/mpeg');
      samples.push(options.body as Uint8Array);
      return Response.json({ artist: 'Artist', title: 'Track' }, { headers: { 'Retry-After': '18' } });
    }
    return new Response(new ReadableStream({ start(c) { stream = c; } }), {
      headers: { 'icy-metaint': '16000', 'icy-br': '32', 'Content-Type': 'audio/mpeg' },
    });
  });
  vi.stubGlobal('fetch', fetch);
  const first = open(undefined, station);
  const second = open(undefined, station);
  const send = async (value: number) => {
    stream.enqueue(Buffer.concat([Buffer.alloc(16000, value), Buffer.of(0)]));
    await vi.advanceTimersByTimeAsync(0);
  };
  await send(1);
  await vi.advanceTimersByTimeAsync(2500);
  await send(2);
  await vi.advanceTimersByTimeAsync(2500);
  expect(samples).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(400);
  await send(3);
  expect(samples).toHaveLength(1);
  const window = (n: number) => Buffer.concat([n, n + 1, n + 2].map(i => Buffer.alloc(16000, i)));
  expect(Buffer.from(samples[0]).equals(window(1))).toBe(true);
  for (let i = 4; i <= 12; i++) {
    await vi.advanceTimersByTimeAsync(1900);
    await send(i);
  }
  await vi.advanceTimersByTimeAsync(900);
  expect(samples).toHaveLength(2);
  expect(Buffer.from(samples[1]).equals(window(10))).toBe(true);
  expect(Buffer.from(samples[0]).equals(window(1))).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(3);
  for (const listener of [first, second]) {
    listener.response.emit('close');
    await listener.done;
  }
  await vi.advanceTimersByTimeAsync(60_000);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['skip', 'leave while filling', 'title while filling'])('cancels a buffered lookup on %s', async mode => {
  vi.useFakeTimers();
  vi.stubEnv('VERCEL', '');
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const fetch = vi.fn(async () => new Response(new ReadableStream({ start(c) { stream = c; } }), {
    headers: { 'icy-metaint': '16000', 'icy-br': '32', 'Content-Type': 'audio/mpeg' },
  }));
  vi.stubGlobal('fetch', fetch);
  const sub = open(undefined, 'radio-pro-b-romania');
  await vi.advanceTimersByTimeAsync(2500);
  stream.enqueue(Buffer.concat([Buffer.alloc(16000), Buffer.of(0)]));
  if (mode !== 'skip') await vi.advanceTimersByTimeAsync(2600);
  if (mode === 'title while filling') {
    const meta = Buffer.alloc(32);
    meta.write("StreamTitle='Artist - Piesa';");
    stream.enqueue(Buffer.concat([Buffer.alloc(16000), Buffer.of(2), meta]));
    await vi.advanceTimersByTimeAsync(9000);
    expect(sub.response.write).toHaveBeenCalledWith(expect.stringContaining('"title":"Piesa"'));
  }
  sub.response.emit('close');
  await sub.done;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps reversed Python responses on their own SSE streams and reuses an in-flight lookup on reconnect', async () => {
  vi.useFakeTimers();
  vi.stubEnv('VERCEL', '');
  const pending = new Map<string, (title: string) => void>();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname !== '/api/identify') return new Response(null, { status: 503 });
    // Let requests complete in the order chosen by the test.
    return new Promise<Response>(resolve => pending.set(searchParams.get('station')!,
      title => resolve(Response.json({ artist: 'Artist', title }))));
  }));
  const pro = 'radio-pro-b-romania', vanilla = 'vanilla-radio-deep';
  const a = open(undefined, pro), b = open(undefined, vanilla);
  const titles = (stream: typeof a) => stream.response.write.mock.calls
    .map(([line]) => line as string).filter(line => line.startsWith('data: {'))
    .map(line => JSON.parse(line.slice(6)).title);
  await vi.advanceTimersByTimeAsync(5000);
  pending.get(vanilla)!('Vanilla');
  await vi.advanceTimersByTimeAsync(1000);
  pending.get(pro)!('Pro-B');
  await vi.advanceTimersByTimeAsync(0);
  expect(titles(a)).toEqual(['Pro-B']);
  expect(titles(b)).toEqual(['Vanilla']);
  b.response.emit('close');
  await b.done;

  await vi.advanceTimersByTimeAsync(15_000);
  const inFlight = pending.get(pro)!;
  a.response.emit('close');
  await a.done;
  await vi.advanceTimersByTimeAsync(2000);
  const next = open(undefined, pro);
  await vi.advanceTimersByTimeAsync(6000);
  expect(pending.get(pro)).toBe(inFlight);
  inFlight('Next');
  await vi.advanceTimersByTimeAsync(0);
  expect(titles(next)).toEqual(['Next']);
  expect(titles(a)).toEqual(['Pro-B']);
  next.response.emit('close');
  await next.done;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels the upstream on disconnect and drops heartbeat and renewal timers', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  vi.stubGlobal('fetch', fetch);
  const { response, done } = open();
  response.emit('close');
  await done;
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('delivers a single Python match to both SSE responses and stops after the last disconnect', async () => {
  vi.useFakeTimers();
  vi.stubEnv('VERCEL', '');
  const lookups = vi.fn(() => Response.json({ artist: 'A', title: 'B' }, { headers: { 'Retry-After': '8' } }));
  const fetch = vi.fn(async (url: string, _options: RequestInit) =>
    url === 'http://127.0.0.1:8765/api/identify?station=europa-fm' ? lookups() : Response.json({ songs: [] }));
  vi.stubGlobal('fetch', fetch);
  const clientHeaders = { accept: 'text/event-stream', authorization: 'Bearer from-browser' };
  const a = open(clientHeaders), b = open();
  await vi.advanceTimersByTimeAsync(5000);
  expect(lookups).toHaveBeenCalledOnce();
  // Only Python gets the server token. Neither the station nor the browser should see it.
  expect(fetch.mock.calls.map(([, options]) => new Headers(options.headers).get('Authorization')))
    .toEqual([null, 'Bearer ' + testSecret]);
  expect(JSON.stringify(a.response.write.mock.calls)).not.toContain(testSecret);
  const event = 'data: {"artist":"A","title":"B","source":"shazam","validForMs":8000}\n\n';
  expect(a.response.write).toHaveBeenCalledWith(event);
  expect(b.response.write).toHaveBeenCalledWith(event);
  a.response.emit('close');
  await a.done;
  await vi.advanceTimersByTimeAsync(8000);
  expect(lookups).toHaveBeenCalledTimes(2);
  b.response.emit('close');
  await b.done;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(lookups).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it('blocks cross-site SSE and keeps JSON requests independent of recognition', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => Response.json({ songs: [] }));
  vi.stubGlobal('fetch', fetch);
  const headers = { accept: 'text/event-stream', 'sec-fetch-site': 'cross-site' };
  const denied = open(headers);
  await denied.done;
  expect(denied.response.writeHead).toHaveBeenCalledWith(403);
  expect(fetch).not.toHaveBeenCalled();
  const json = open({ accept: 'application/json' });
  await vi.advanceTimersByTimeAsync(15_000);
  await json.done;
  expect(json.response.end).toHaveBeenCalledWith('null');
  expect(fetch).toHaveBeenCalledOnce();
});
