import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import identifyProB from '../api/identify-pro-b';

const fetchMock = vi.fn();
let time = Date.now();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(time += 60_000);
  vi.stubEnv('AUDIOTAG_API_KEY', 'server-only');
  vi.stubGlobal('fetch', fetchMock.mockReset());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function open(method = 'POST', action = 'identify') {
  const req = { method, headers: { 'x-coji-action': action } } as unknown as IncomingMessage;
  const res = Object.assign(new EventEmitter(), {
    setHeader: vi.fn(), writeHead: vi.fn().mockReturnThis(), end: vi.fn(), destroyed: false,
  });
  const done = identifyProB(req, res as unknown as ServerResponse);
  return { res, done };
}

const budget = (seconds = 100) => Response.json({ success: true, identification_free_sec_remainder: seconds });

it('requires a configured key and an explicit identification request', async () => {
  const get = open('GET'), form = open('POST', '');
  vi.stubEnv('AUDIOTAG_API_KEY', '');
  const missing = open();
  await Promise.all([get.done, form.done, missing.done]);
  expect(get.res.writeHead).toHaveBeenCalledWith(405, { Allow: 'POST' });
  expect(form.res.writeHead).toHaveBeenCalledWith(403);
  expect(missing.res.writeHead).toHaveBeenCalledWith(503);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('shares a bounded Pro-B clip, polls the job and returns only the best valid title and artist', async () => {
  const cancel = vi.fn();
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(410_000)); }, cancel,
  });
  const mp3 = new Response(stream, { headers: { 'content-type': 'audio/mpeg', 'icy-br': '320' } });
  fetchMock.mockResolvedValueOnce(budget()).mockResolvedValueOnce(mp3)
    .mockResolvedValueOnce(Response.json({ success: true, token: 'job' }))
    .mockResolvedValueOnce(Response.json({ success: true, result: 'wait' }))
    .mockResolvedValueOnce(Response.json({ success: true, result: 'found', data: [
      { confidence: 12, tracks: [['Other', 'Someone']] },
      { confidence: 92, tracks: [['Yellow', 'Coldplay', 'Parachutes', 2000]] },
    ] }));
  const a = open(), b = open();
  await vi.advanceTimersByTimeAsync(2100);
  await Promise.all([a.done, b.done]);
  for (const { res } of [a, b]) {
    expect(res.end).toHaveBeenCalledWith(JSON.stringify({ artist: 'Coldplay', title: 'Yellow' }));
  }
  const calls = fetchMock.mock.calls;
  expect(calls.map(([, options]) => options.body?.get('action'))).toEqual([
    'stat', undefined, 'identify', 'get_result', 'get_result',
  ]);
  expect(calls[1][0]).toBe('https://live.radioprob.ro/8888/live');
  expect(cancel).toHaveBeenCalledOnce();
  const form = calls[2][1].body;
  expect(form.get('apikey')).toBe('server-only');
  expect(form.get('file').size).toBe(400_000);
  expect(form.get('time_len')).toBe('10');
  expect(calls[3][1].body.get('token')).toBe('job');
});

it('does not open the radio stream when the free allowance is too low', async () => {
  fetchMock.mockResolvedValueOnce(budget(9));
  const { res, done } = open();
  await done;
  expect(res.writeHead).toHaveBeenCalledWith(429);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('stops work when the last waiting player leaves', async () => {
  fetchMock.mockImplementation((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  const a = open(), b = open();
  const signal = fetchMock.mock.calls[0][1].signal;
  a.res.emit('close');
  expect(signal.aborted).toBe(false);
  b.res.emit('close');
  await Promise.all([a.done, b.done]);
  expect(signal.aborted).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
