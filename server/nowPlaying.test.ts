import { afterEach, expect, it, vi } from 'vitest';
import stations from '../src/stations.json';
import { subscribe } from './nowPlaying';
import { feeds } from './radioTrack';
import { icyParser } from '../src/js/icy';

const station = (id: string) => stations.find(s => s.id === id)!;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function block(title: string | null) {
  const data = new TextEncoder().encode(title === null ? '' : "StreamTitle='" + title + "';json='{}';");
  const count = Math.ceil(data.length / 16);
  const bytes = new Uint8Array(5 + count * 16);
  bytes.set([1, 2, 3, 4, count]);
  bytes.set(data, 5);
  return bytes;
}

function stream() {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
  const response = new Response(body, { headers: { 'icy-metaint': '4' } });
  return { response, send: (title: string | null) => source.enqueue(block(title)) };
}

it('separates all audio bytes from fragmented ICY, even at UTF-8 boundaries', () => {
  const titles: (string | null)[] = [];
  const audio: number[] = [];
  const parse = icyParser(4, title => titles.push(title));
  const chunks = [block("A - Don't stop cântând"), block(null), block(''), block('B - Next')];
  for (const byte of chunks.flatMap(chunk => [...chunk])) {
    parse(new Uint8Array([byte]), part => audio.push(...part));
  }
  expect(titles).toEqual(["A - Don't stop cântând", null, '', 'B - Next']);
  expect(audio).toEqual([1, 2, 3, 4, 1, 2, 3, 4, 1, 2, 3, 4, 1, 2, 3, 4]);
});

it('shares a stream, replays the latest track, suppresses repeats and releases the last listener', async () => {
  const icy = stream();
  const fetch = vi.fn().mockResolvedValue(icy.response);
  vi.stubGlobal('fetch', fetch);
  const a = vi.fn(), b = vi.fn();
  const radio = station('vanilla-radio-smooth');
  const stopA = subscribe(radio, a);
  icy.send('A - Piesă');
  await vi.waitFor(() => expect(a).toHaveBeenCalledWith({ artist: 'A', title: 'Piesă' }));
  const stopB = subscribe(radio, b);
  expect(b).toHaveBeenCalledWith({ artist: 'A', title: 'Piesă' });
  const [url, options] = fetch.mock.calls[0];
  expect(url).toBe(radio.url);
  expect(options.headers).toEqual({ 'Icy-MetaData': '1' });
  stopA();
  expect(options.signal.aborted).toBe(false);
  icy.send(null);
  icy.send('A - Piesă');
  icy.send("B - Don't stop");
  icy.send('');
  await vi.waitFor(() => expect(b).toHaveBeenLastCalledWith(null));
  expect(b).toHaveBeenCalledTimes(3);
  expect(b).toHaveBeenNthCalledWith(2, { artist: 'B', title: "Don't stop" });
  expect(a).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  stopB();
  expect(options.signal.aborted).toBe(true);
});

it('cancels the public feed when live ICY metadata takes over', async () => {
  const icy = stream();
  const fetch = vi.fn().mockResolvedValueOnce(icy.response)
    .mockResolvedValueOnce(Response.json([{ artist: 'A', titlu: 'B', interval: 3 }]));
  vi.stubGlobal('fetch', fetch);
  const listener = vi.fn();
  const radio = station('radio-guerrilla');
  const stop = subscribe(radio, listener);
  icy.send('Radio Guerrilla');
  await vi.waitFor(() => expect(listener).toHaveBeenCalledWith({ artist: 'A', title: 'B' }));
  expect(fetch.mock.calls[1][0]).toBe(feeds[radio.id]);
  icy.send('C - D');
  await vi.waitFor(() => expect(listener).toHaveBeenCalledWith({ artist: 'C', title: 'D' }));
  stop();
});

it('skips ICY on HLS and fails quietly on an oversized feed', async () => {
  const json = '{"steps":{"song":{"embedType":"song","authors":"A","title":"B","start":1,"end":9999999999}}}';
  const fetch = vi.fn().mockResolvedValue(new Response(json.padEnd(1_000_000)));
  vi.stubGlobal('fetch', fetch);
  const fip = station('fip-radio-france');
  const listener = vi.fn();
  const stop = subscribe(fip, listener);
  await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(null));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe(feeds[fip.id]);
  stop();
});

it('limits silent stream connections and cancels delayed retries', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  vi.stubGlobal('fetch', fetch);
  const listener = vi.fn();
  const stop = subscribe(station('vibe-fm'), listener);
  await vi.advanceTimersByTimeAsync(4000);
  expect(listener).toHaveBeenCalledWith(null);
  stop();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetch).toHaveBeenCalledTimes(1);
});
