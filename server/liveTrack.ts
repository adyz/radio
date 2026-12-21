import { randomUUID } from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import { track, type RadioTrack, type Station } from '../src/js/radioTrack.js';
import { subscribe } from './nowPlaying.js';
import { readDisplay, readRecognition } from './recognitionCache.js';
import { StreamAudio, type AudioSample } from './streamAudio.js';

// Identifies this in-memory channel registry across concurrent SSE requests.
const instance = randomUUID().slice(0, 8);

const interval = 15_000;
const stationGrace = 5000;
// Retry-After from Python rounds up to whole seconds. A follower should
// check just after the worker that initiated the previous capture.
const followerDelay = 1200;
type RecognitionMiss = { source: 'shazam'; matched: false; missId: string; cleared?: true };
type LiveTrack = (RadioTrack & {
  source?: 'shazam'; validForMs?: number; displayForMs?: number; captureId?: string; firstMissId?: string;
}) | RecognitionMiss;
type Listener = (song: LiveTrack | null) => void;
type Identify = {
  (station: Station, signal: AbortSignal, sample?: AudioSample): Promise<Response>;
  snapshot?: (station: Station, signal: AbortSignal) => Promise<Response>;
};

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
  async function request(station: Station, signal: AbortSignal, mode: 'state' | 'snapshot', sample?: AudioSample) {
    if (!base) throw new Error('Missing deployment URL');
    const requestHeaders = new Headers(headers);
    requestHeaders.set('X-Recognition-Mode', mode);
    if (sample) requestHeaders.set('Content-Type', sample.type);
    return fetch(base + '/api/identify?station=' + encodeURIComponent(station.id), {
      method: 'POST', headers: requestHeaders, body: sample?.bytes, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(mode === 'snapshot' ? 4000 : 30_000)]),
    });
  }
  const identify: Identify = (station, signal, sample) => request(station, signal, 'state', sample);
  if (process.env.COJI_REDIS_URL || process.env.REDIS_URL || process.env.KV_URL) {
    identify.snapshot = (station, signal) => request(station, signal, 'snapshot');
  }
  return identify;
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
  private displayUntil = 0;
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
        if (this.freshUntil || this.displayUntil) return;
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

  private share(display: NonNullable<ReturnType<typeof readDisplay>>, validForMs = 0) {
    const { song, captureId, firstMissId, expiresAt, missId } = display;
    if (!song) {
      if (this.latest && 'missId' in this.latest && this.latest.missId === missId) return;
      return this.publish({ source: 'shazam', matched: false, missId, cleared: true }, 0, expiresAt);
    }
    if (this.latest && 'title' in this.latest && this.latest.captureId === captureId) {
      // Existing listeners get the miss once. Late listeners need both the
      // original song and the first missed capture on their initial event.
      if (firstMissId && !this.latest.firstMissId) {
        this.latest.firstMissId = firstMissId;
        for (const listener of this.listeners.keys()) {
          listener({ source: 'shazam', matched: false, missId: firstMissId });
        }
      }
      return;
    }
    this.publish({ ...song, captureId, firstMissId }, validForMs, expiresAt);
  }

  private publish(song: LiveTrack | null, validForMs = 0, displayUntil = 0) {
    this.latest = song;
    this.freshUntil = validForMs ? Date.now() + validForMs : 0;
    this.displayUntil = displayUntil;
    for (const listener of this.listeners.keys()) this.replay(listener);
  }

  private replay(listener: Listener) {
    if (this.latest === undefined) return;
    if (!this.freshUntil && !this.displayUntil) return listener(this.latest);
    const now = Date.now();
    if ((this.displayUntil || this.freshUntil) <= now) return;
    const validForMs = Math.max(0, this.freshUntil - now);
    const displayForMs = this.displayUntil ? this.displayUntil - now : undefined;
    if (this.latest && 'title' in this.latest) listener({ ...this.latest, source: 'shazam', validForMs, displayForMs });
    else listener(this.latest);
  }

  private startRecognition() {
    if (this.recognition) return;
    this.recognition = new AbortController();
    this.lookupAfter = Date.now() + stationGrace + this.stagger;
    // A warm result (or a remote capture) doesn't need the station grace period.
    void this.follow(this.recognition.signal, true);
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

  private async restore(signal: AbortSignal) {
    const snapshot = this.listeners.values().next().value?.snapshot;
    if (!snapshot) return;
    try {
      const response = await snapshot(this.station, signal);
      const display = response.ok && readDisplay(this.station, await response.json());
      if (display && !signal.aborted && !this.reusable) this.share(display);
    } catch {
      // A cold read must never hold up the normal ICY or sampling path.
      if (!signal.aborted) this.log('snapshot=error');
    }
  }

  private async follow(signal: AbortSignal, initial = false) {
    this.reusable = false;
    const cached = await readRecognition(this.station).catch(() => {
      this.log('cache=error');
    });
    if (signal.aborted) return;
    if (cached) {
      this.reusable = true;
      this.logRecognition('cache=hit', cached.status, cached.song);
      if (cached.display) this.share(cached.display, cached.song ? cached.validForMs : 0);
      else this.publishRecognition(cached.song, cached.validForMs ?? cached.delay, cached.missId, cached.captureId);
      const offset = cached.status === 202 ? 0 : followerDelay + this.stagger;
      if (!signal.aborted) this.schedule(signal, cached.delay + offset);
      return;
    }

    // One read per cold channel, shared by everyone joining during grace.
    if (initial) void this.restore(signal);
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
    let display: ReturnType<typeof readDisplay>;
    let offset = 0;
    try {
      const response = await identify(this.station, signal, sample);
      const cache = response.headers.get('X-Recognition-Cache') || 'unknown';
      // A cold-start race can also produce a follower inside Python.
      if (cache === 'hit' && response.status !== 202) offset = followerDelay + this.stagger;
      retryAfter = Number(response.headers.get('Retry-After')) * 1000;
      if (response.status === 429 && !retryAfter) retryAfter = 30_000;
      const hasDisplay = response.headers.get('X-Recognition-Display') === '1';
      if (response.status === 200 || hasDisplay) {
        const ttl = response.headers.get('X-Recognition-Valid-For-Ms');
        if (ttl !== null) validForMs = Math.min(interval, Number(ttl));
        captureId = response.headers.get('X-Recognition-Id') ?? undefined;
        missId = response.headers.get('X-Recognition-Miss') ?? undefined;
        const body = await response.json();
        if (hasDisplay) display = readDisplay(this.station, body?.display);
        const data = hasDisplay ? body?.song : body;
        if (response.status === 200) song = data === null ? null : track(this.station, data?.artist, data?.title) ?? undefined;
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
    if (display) this.share(display, song ? Math.min(validForMs, delay) : 0);
    else if (validForMs > 0) this.publishRecognition(song, Math.min(validForMs, delay), missId, captureId);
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
