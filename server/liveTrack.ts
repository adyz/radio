import { randomUUID } from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import { track, type RadioTrack, type Station } from '../src/js/radioTrack.js';
import { subscribe } from './nowPlaying.js';
import { readRecognition } from './recognitionCache.js';
import { StreamAudio, type AudioSample } from './streamAudio.js';

// Identifies this in-memory channel registry across concurrent SSE requests.
const instance = randomUUID().slice(0, 8);

const interval = 15_000;
const stationGrace = 5000;
// Retry-After from Python rounds up to whole seconds. A follower should
// check just after the worker that initiated the previous capture.
const followerDelay = 1200;
type RecognitionMiss = { source: 'shazam'; matched: false; missId: string };
type LiveTrack = (RadioTrack & { source?: 'shazam'; validForMs?: number; captureId?: string }) | RecognitionMiss;
type Listener = (song: LiveTrack | null) => void;
type Identify = (station: Station, signal: AbortSignal, sample?: AudioSample) => Promise<Response>;

// Only call the project's own Python route. An incoming Host header can
// select a known deployment alias, never supply a destination.
export function recognizer(host?: string, cookies?: string): Identify | undefined {
  const secret = process.env.COJI_IDENTIFY_SECRET?.trim();
  if (!secret || !/^[!-~]{32,}$/.test(secret)) return;

  const { VERCEL, VERCEL_URL, VERCEL_BRANCH_URL, VERCEL_ENV, VERCEL_PROJECT_PRODUCTION_URL } = process.env;
  const production = VERCEL_ENV === 'production' ? VERCEL_PROJECT_PRODUCTION_URL : undefined;
  const sameHost = host && [VERCEL_URL, VERCEL_BRANCH_URL, production].includes(host);
  const target = sameHost ? host : production || VERCEL_URL;
  const base = VERCEL ? target && 'https://' + target : 'http://127.0.0.1:8765';
  const headers = new Headers({ Authorization: 'Bearer ' + secret });
  // Protected Vercel previews require the same-origin deployment cookie.
  if (VERCEL && sameHost) {
    const auth = cookies?.split(/;\s*/).find(cookie => cookie.startsWith('_vercel_jwt='));
    if (auth) headers.set('Cookie', auth);
  }
  return async (station, signal, sample) => {
    if (!base) throw new Error('Missing deployment URL');
    const requestHeaders = new Headers(headers);
    if (sample) requestHeaders.set('Content-Type', sample.type);
    return fetch(base + '/api/identify?station=' + encodeURIComponent(station.id), {
      method: 'POST', headers: requestHeaders, body: sample?.bytes, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
  };
}

class LiveChannel {
  // Spread simultaneous starts and failover between processes, once per
  // station channel. The worker making captures keeps its normal cadence.
  private stagger = process.env.VERCEL ? Math.floor(Math.random() * 800) : 0;
  private listeners = new Map<Listener, Identify>();
  private audio = new StreamAudio();
  private stopRadio!: () => void;
  private recognition?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private latest?: LiveTrack | null;
  private freshUntil = 0;
  private lookupAfter = 0;
  // Keep the current capture or its retry deadline across a gap in listeners.
  private reusable = false;

  constructor(private station: Station) {}

  private startRadio() {
    this.stopRadio = subscribe(this.station, song => {
      if (song) {
        this.stopRecognition();
      } else {
        // An empty ICY block must not erase a Shazam match.
        if (this.freshUntil) return;
        this.startRecognition();
      }
      this.publish(song);
    }, this.audio);
    // The source may be silent or still connecting.
    if (!this.latest) this.startRecognition();
  }

  private log(event: string) {
    if (!process.env.VERCEL) return;
    console.info(`radio instance=${instance} station=${this.station.id} listeners=${this.listeners.size} ${event}`);
  }

  private logRecognition(origin: string, status: number, song?: RadioTrack | null) {
    // A successful HTTP response can still be an unmatched sample. Only log
    // validated public track fields, never the upstream payload or audio.
    const match = status === 200 ? ` match=${!!song}` : '';
    const detail = song && this.station.id === 'radio-pro-b-romania'
      ? ` track=${JSON.stringify(song)}` : '';
    this.log(`${origin} status=${status}${match}${detail}`);
  }

  private publishRecognition(song: RadioTrack | null | undefined, validForMs: number, missId?: string, captureId?: string) {
    // Only completed captures have a song or a stable miss ID.
    if (song) this.publish(captureId ? { ...song, captureId } : song, validForMs);
    else if (song === null && missId) this.publish({ source: 'shazam', matched: false, missId }, validForMs);
  }

  private publish(song: LiveTrack | null, validForMs = 0) {
    this.latest = song;
    this.freshUntil = validForMs ? Date.now() + validForMs : 0;
    for (const listener of this.listeners.keys()) this.replay(listener);
  }

  private replay(listener: Listener) {
    if (this.latest === undefined) return;
    if (!this.freshUntil) return listener(this.latest);
    const validForMs = this.freshUntil - Date.now();
    if (validForMs <= 0) return;
    if (this.latest && 'title' in this.latest) listener({ ...this.latest, source: 'shazam', validForMs });
    else listener(this.latest);
  }

  private startRecognition() {
    if (this.recognition) return;
    this.recognition = new AbortController();
    this.lookupAfter = Date.now() + stationGrace + this.stagger;
    // A warm result (or a remote capture) doesn't need the station grace period.
    void this.follow(this.recognition.signal);
  }

  private stopRecognition() {
    clearTimeout(this.timer);
    this.recognition?.abort();
    this.recognition = undefined;
    this.reusable = false;
  }

  private schedule(signal: AbortSignal, delay: number) {
    this.timer = setTimeout(() => {
      if (this.listeners.size) void this.follow(signal);
      else channels.delete(this.station.id);
    }, delay);
  }

  private async follow(signal: AbortSignal) {
    this.reusable = false;
    const cached = await readRecognition(this.station).catch(() => {
      this.log('cache=error');
    });
    if (signal.aborted) return;
    if (cached) {
      this.reusable = true;
      this.logRecognition('cache=hit', cached.status, cached.song);
      this.publishRecognition(cached.song, cached.validForMs ?? cached.delay, cached.missId, cached.captureId);
      const offset = cached.status === 202 ? 0 : followerDelay + this.stagger;
      if (!signal.aborted) this.schedule(signal, cached.delay + offset);
      return;
    }

    // Recheck the regional cache after the grace period. Another instance
    // might have started a capture while we waited for broadcaster metadata.
    const remaining = this.lookupAfter - Date.now();
    if (remaining > 0) return this.schedule(signal, remaining);
    const sample = await this.audio.sample(signal);
    if (signal.aborted) return;
    const identify = this.listeners.values().next().value;
    if (!identify) return;
    this.reusable = true;
    const pending = this.capture(identify, signal, sample);
    // Let this one fetch settle even when Vercel closes the originating SSE.
    if (process.env.VERCEL) waitUntil(pending);
    await pending;
  }

  private async capture(identify: Identify, signal: AbortSignal, sample?: AudioSample) {
    this.log('python=start');
    const started = Date.now();
    let song: RadioTrack | null | undefined;
    let missId: string | undefined;
    let captureId: string | undefined;
    let retryAfter = 0;
    let validForMs = interval;
    let offset = 0;
    try {
      const response = await identify(this.station, signal, sample);
      const cache = response.headers.get('X-Recognition-Cache') || 'unknown';
      // A cold-start race can also produce a follower inside Python.
      if (cache === 'hit' && response.status !== 202) offset = followerDelay + this.stagger;
      retryAfter = Number(response.headers.get('Retry-After')) * 1000;
      if (response.status === 429 && !retryAfter) retryAfter = 30_000;
      if (response.status === 200) {
        const ttl = response.headers.get('X-Recognition-Valid-For-Ms');
        if (ttl !== null) validForMs = Math.min(interval, Number(ttl));
        captureId = response.headers.get('X-Recognition-Id') ?? undefined;
        missId = response.headers.get('X-Recognition-Miss') ?? undefined;
        const data = await response.json();
        song = data === null ? null : track(this.station, data?.artist, data?.title) ?? undefined;
      } else {
        await response.body?.cancel();
      }
      if (!signal.aborted) this.logRecognition(`python=${cache}`, response.status, song);
    } catch {
      this.log(signal.aborted ? 'python=cancelled' : 'python=error');
    }
    if (signal.aborted) return;
    const delay = Math.max(1000, retryAfter || interval - (Date.now() - started));
    // Reconfirmations renew the display timeout even for identical text.
    if (validForMs > 0) this.publishRecognition(song, Math.min(validForMs, delay), missId, captureId);
    if (!signal.aborted) this.schedule(signal, delay + offset);
  }

  add(listener: Listener, identify: Identify) {
    if (!this.listeners.size) {
      if (this.reusable) this.lookupAfter = Date.now() + stationGrace + this.stagger;
      this.startRadio();
      if (this.reusable) this.log('recognition=resume');
    }
    this.listeners.set(listener, identify);
    this.log('sse=join');
    this.replay(listener);
    return () => {
      if (!this.listeners.delete(listener)) return;
      this.log('sse=leave');
      if (this.listeners.size) return;
      this.stopRadio();
      // Python may already be sampling. Let the one bounded request finish
      // even when the last SSE disconnects. Its timer only evicts an idle channel.
      if (this.reusable) return;
      this.stopRecognition();
      channels.delete(this.station.id);
    };
  }
}

// Only SSE listeners keep recognition alive. A one-shot GET still uses
// the underlying broadcaster subscription without starting a lookup.
const channels = new Map<string, LiveChannel>();

export function subscribeLive(station: Station, listener: Listener, identify: Identify | undefined) {
  // Without a server secret, keep the station's metadata but skip recognition entirely.
  if (!identify) return subscribe(station, listener);
  let channel = channels.get(station.id);
  if (!channel) {
    channel = new LiveChannel(station);
    channels.set(station.id, channel);
  }
  return channel.add(listener, identify);
}
