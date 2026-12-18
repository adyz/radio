import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import nowPlaying from '../api/now-playing';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function open() {
  const request = Object.assign(new EventEmitter(), {
    method: 'GET', url: '/api/now-playing?station=europa-fm', headers: { accept: 'text/event-stream' },
  });
  const response = Object.assign(new EventEmitter(), {
    setHeader: vi.fn(), write: vi.fn(), end: vi.fn(),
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
