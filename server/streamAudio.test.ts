import { afterEach, expect, it, vi } from 'vitest';
import { StreamAudio, streamFormat } from './streamAudio';

afterEach(() => vi.useRealTimers());

const format = { type: 'audio/mpeg', size: 6 };
const signal = () => new AbortController().signal;

it('bounds allocations to supported ICY bitrates and formats', () => {
  const parse = (type: string, rate: string) => streamFormat(new Headers({ 'Content-Type': type, 'icy-br': rate }));
  expect(parse('audio/mpeg; charset=binary', '320')).toEqual({ type: 'audio/mpeg', size: 480_000 });
  expect(parse('audio/aacp', '32')).toEqual({ type: 'audio/aacp', size: 48_000 });
  for (const rate of ['', 'NaN', '31', '32.5', '321']) expect(parse('audio/aac', rate)).toBeUndefined();
  expect(parse('text/plain', '128')).toBeUndefined();
});

it('snapshots only the latest window in order, even after oversized writes', async () => {
  const audio = new StreamAudio();
  audio.write(format, Uint8Array.of(1, 2, 3, 4));
  const first = audio.sample(signal());
  audio.write(format, Uint8Array.of(5, 6, 7));
  const snapshot = await first;
  audio.write(format, Uint8Array.of(8, 9));
  expect(snapshot?.bytes).toEqual(Uint8Array.of(2, 3, 4, 5, 6, 7));
  expect((await audio.sample(signal()))?.bytes).toEqual(Uint8Array.of(4, 5, 6, 7, 8, 9));
  audio.write(format, Uint8Array.of(0, 1, 2, 3, 4, 5, 6, 7));
  expect((await audio.sample(signal()))?.bytes).toEqual(Uint8Array.of(2, 3, 4, 5, 6, 7));
});

it('drops incomplete, disconnected and stale audio and bounds the first wait', async () => {
  vi.useFakeTimers();
  const audio = new StreamAudio();
  expect(await audio.sample(signal())).toBeUndefined();
  audio.write(format, Uint8Array.of(1, 2));
  const cancelled = new AbortController();
  const first = audio.sample(cancelled.signal);
  cancelled.abort();
  expect(await first).toBeUndefined();
  const disconnected = audio.sample(signal());
  audio.reset();
  expect(await disconnected).toBeUndefined();
  audio.write(format, Uint8Array.of(3, 4, 5, 6));
  const incomplete = audio.sample(signal());
  await vi.advanceTimersByTimeAsync(8000);
  expect(await incomplete).toBeUndefined();
  audio.write(format, Uint8Array.of(7, 8, 9, 10, 11, 12));
  await vi.advanceTimersByTimeAsync(3001);
  expect(await audio.sample(signal())).toBeUndefined();
  audio.write(format, Uint8Array.of(13, 14));
  const resumed = audio.sample(signal());
  audio.write(format, Uint8Array.of(15, 16, 17, 18));
  expect((await resumed)?.bytes).toEqual(Uint8Array.of(13, 14, 15, 16, 17, 18));
  expect(vi.getTimerCount()).toBe(0);
});
