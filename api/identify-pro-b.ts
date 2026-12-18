import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import stations from '../src/stations.json' with { type: 'json' };
import { track, type RadioTrack } from '../src/js/radioTrack.js';

const station = stations.find(s => s.id === 'radio-pro-b-romania')!;
const seconds = 10;

// Only the station's public MP3 is accepted. Never forward a client URL or upload.
async function sample(signal: AbortSignal) {
  const response = await fetch(station.url, { redirect: 'error', signal });
  if (!response.body) throw new Error('Empty MP3 stream');
  const reader = response.body.getReader();
  try {
    const bitrate = Number(response.headers.get('icy-br'));
    if (!response.ok || !response.headers.get('content-type')?.startsWith('audio/mpeg') ||
        !Number.isInteger(bitrate) || bitrate < 32 || bitrate > 320) throw new Error('Invalid MP3 stream');
    const audio = new Uint8Array(seconds * bitrate * 125);
    for (let offset = 0; offset < audio.length;) {
      const { done, value } = await reader.read();
      if (done) throw new Error('Incomplete sample');
      const part = value.subarray(0, audio.length - offset);
      audio.set(part, offset);
      offset += part.length;
    }
    return new Blob([audio], { type: 'audio/mpeg' });
  } finally {
    await reader.cancel();
  }
}

type Reply = {
  success: boolean;
  identification_free_sec_remainder?: number;
  token?: string;
  result?: string;
  data?: { confidence: number; tracks: unknown[][] }[];
};

async function identify(key: string, signal: AbortSignal) {
  async function request(action: string, fields: Record<string, string | Blob> = {}) {
    const body = new FormData();
    body.set('apikey', key);
    body.set('action', action);
    for (const [name, value] of Object.entries(fields)) {
      if (typeof value === 'string') body.set(name, value);
      else body.set(name, value, 'pro-b.mp3');
    }
    const response = await fetch('https://audiotag.info/api', { method: 'POST', body, signal, redirect: 'error' });
    if (!response.ok) throw new Error('AudioTag unavailable');
    const result: Reply = await response.json();
    if (!result.success) throw new Error('AudioTag request failed');
    return result;
  }

  const budget = (await request('stat')).identification_free_sec_remainder;
  if (typeof budget !== 'number' || !Number.isFinite(budget)) throw new Error('Unknown free balance');
  if (budget < seconds) return 'quota';
  const { token } = await request('identify', { file: await sample(signal), time_len: String(seconds) });
  if (!token) throw new Error('Missing recognition token');
  for (let attempt = 0; attempt < 15; attempt++) {
    await sleep(1000, undefined, { signal });
    const reply = await request('get_result', { token });
    if (reply.result === 'wait') continue;
    if (reply.result === 'not found') return null;
    if (reply.result !== 'found' || !Array.isArray(reply.data)) throw new Error('Invalid result');
    for (const match of reply.data.sort((a, b) => b.confidence - a.confidence)) {
      for (const [title, artist] of match.tracks) {
        const song = track(station, artist, title);
        if (song) return song;
      }
    }
    return null;
  }
  throw new Error('Recognition timed out');
}

// Concurrent clicks on the same instance share one sample and one recognition.
let last: {
  time: number;
  result: Promise<RadioTrack | null | 'quota'>;
  controller: AbortController;
  listeners: Set<ServerResponse>;
} | undefined;

export default async function identifyProB(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
  if (req.headers['x-coji-action'] !== 'identify') return res.writeHead(403).end();
  const key = process.env.AUDIOTAG_API_KEY?.trim();
  if (!key) return res.writeHead(503).end();

  const time = Date.now();
  if (!last || time - last.time >= 30_000) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
    last = { time, controller, result: identify(key, signal), listeners: new Set() };
  }
  const job = last;
  job.listeners.add(res);
  function disconnect() {
    if (job.listeners.delete(res) && job.listeners.size === 0) {
      job.controller.abort();
      if (last === job) last = undefined;
    }
  }
  res.once('close', disconnect);
  try {
    const song = await job.result;
    if (res.destroyed) return;
    if (song === 'quota') return res.writeHead(429).end();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(song));
  } catch {
    if (!res.destroyed) res.writeHead(502).end();
  } finally {
    res.off('close', disconnect);
    job.listeners.delete(res);
  }
}
