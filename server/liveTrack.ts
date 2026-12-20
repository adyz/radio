import { randomUUID } from 'node:crypto';
import { track, type RadioTrack, type Station } from '../src/js/radioTrack.js';
import { subscribe } from './nowPlaying.js';
import { readRecognition, shazamOnly } from './recognitionCache.js';

// Identifies this in-memory channel registry across concurrent SSE requests.
const instance = randomUUID().slice(0, 8);

const interval = 15_000;
// Retry-After from Python rounds up to whole seconds. A follower should
// check just after the worker that initiated the previous capture.
const followerDelay = 1200;
type LiveTrack = (RadioTrack & { source?: 'shazam'; validForMs?: number })
  | { source: 'shazam'; matched: false; missId?: string };
type Listener = (song: LiveTrack | null) => void;
type Identify = (station: Station, signal: AbortSignal) => Promise<Response>;

// Only call the project's own Python route. An incoming Host header can
// select a known deployment alias, never supply a destination.
export function recognizer(host?: string, cookies?: string): Identify {
  const { VERCEL, VERCEL_URL, VERCEL_BRANCH_URL, VERCEL_ENV, VERCEL_PROJECT_PRODUCTION_URL } = process.env;
  const production = VERCEL_ENV === 'production' ? VERCEL_PROJECT_PRODUCTION_URL : undefined;
  const sameHost = host && [VERCEL_URL, VERCEL_BRANCH_URL, production].includes(host);
  const target = sameHost ? host : production || VERCEL_URL;
  const base = VERCEL ? target && 'https://' + target : 'http://127.0.0.1:8765';
  const headers = new Headers({ 'X-Coji-Action': 'identify' });
  // Protected Vercel previews require the same-origin deployment cookie.
  if (VERCEL && sameHost) {
    const auth = cookies?.split(/;\s*/).find(cookie => cookie.startsWith('_vercel_jwt='));
    if (auth) headers.set('Cookie', auth);
  }
  return async (station, signal) => {
    if (!base) throw new Error('Missing deployment URL');
    return fetch(base + '/api/identify?station=' + encodeURIComponent(station.id), {
      method: 'POST', headers, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
  };
}

class LiveChannel {
  // Spread simultaneous starts and failover between processes, once per
  // station channel. The worker making captures keeps its normal cadence.
  private stagger = process.env.VERCEL ? Math.floor(Math.random() * 800) : 0;
  private listeners = new Map<Listener, Identify>();
  private stopRadio?: () => void;
  private recognition?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private latest?: RadioTrack | null;
  private freshUntil = 0;
  private missId?: string;

  constructor(private station: Station) {
    if (shazamOnly) {
      this.startRecognition();
      return;
    }
    this.stopRadio = subscribe(station, song => {
      if (song) {
        this.stopRecognition();
      } else {
        // An empty ICY block must not erase a Shazam match.
        if (this.freshUntil) return;
        this.startRecognition();
      }
      this.publish(song);
    });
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
    const detail = song && (shazamOnly || this.station.id === 'radio-pro-b-romania')
      ? ` track=${JSON.stringify(song)}` : '';
    this.log(`${origin} status=${status}${match}${detail}`);
  }

  private publishRecognition(song: RadioTrack | null | undefined, validForMs: number, missId?: string) {
    // A pending sample, transport error or cooldown isn't a completed miss.
    if (song || (song === null && (shazamOnly || this.station.id === 'radio-pro-b-romania'))) {
      this.missId = missId;
      this.publish(song, validForMs);
    }
  }

  private publish(song: RadioTrack | null, validForMs = 0) {
    this.latest = song;
    this.freshUntil = validForMs ? Date.now() + validForMs : 0;
    for (const listener of this.listeners.keys()) this.replay(listener);
  }

  private replay(listener: Listener) {
    if (this.latest === undefined) return;
    if (!this.freshUntil) return listener(this.latest);
    const validForMs = this.freshUntil - Date.now();
    if (validForMs <= 0) return;
    if (this.latest) listener({ ...this.latest, source: 'shazam', validForMs });
    else listener({ source: 'shazam', matched: false, missId: this.missId });
  }

  private startRecognition() {
    if (this.recognition) return;
    this.recognition = new AbortController();
    this.schedule(this.recognition.signal, 5000 + this.stagger);
  }

  private stopRecognition() {
    clearTimeout(this.timer);
    this.recognition?.abort();
    this.recognition = undefined;
  }

  private schedule(signal: AbortSignal, delay: number) {
    this.timer = setTimeout(() => this.follow(signal), delay);
  }

  private async follow(signal: AbortSignal) {
    const cached = await readRecognition(this.station).catch(() => {
      this.log('cache=error');
    });
    if (signal.aborted) return;
    if (cached) {
      this.logRecognition('cache=hit', cached.status, cached.song);
      this.publishRecognition(cached.song, cached.delay, cached.missId);
      const offset = cached.status === 202 ? 0 : followerDelay + this.stagger;
      if (!signal.aborted) this.schedule(signal, cached.delay + offset);
      return;
    }

    const identify = this.listeners.values().next().value;
    if (!identify) return;
    this.log('python=start');
    const started = Date.now();
    let song: RadioTrack | null | undefined;
    let missId: string | undefined;
    let retryAfter = 0;
    let offset = 0;
    try {
      const response = await identify(this.station, signal);
      const cache = response.headers.get('X-Recognition-Cache') || 'unknown';
      // A cold-start race can also produce a follower inside Python.
      if (cache === 'hit' && response.status !== 202) offset = followerDelay + this.stagger;
      retryAfter = Number(response.headers.get('Retry-After')) * 1000;
      if (response.status === 429 && !retryAfter) retryAfter = 30_000;
      if (response.status === 200) {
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
    this.publishRecognition(song, Math.min(interval, delay), missId);
    if (!signal.aborted) this.schedule(signal, delay + offset);
  }

  add(listener: Listener, identify: Identify) {
    this.listeners.set(listener, identify);
    this.log('sse=join');
    this.replay(listener);
    return () => {
      if (!this.listeners.delete(listener)) return;
      this.log('sse=leave');
      if (this.listeners.size) return;
      this.stopRecognition();
      this.stopRadio?.();
      channels.delete(this.station.id);
    };
  }
}

// Only SSE listeners keep recognition alive. A one-shot GET still uses
// the underlying broadcaster subscription without starting a lookup.
const channels = new Map<string, LiveChannel>();

export function subscribeLive(station: Station, listener: Listener, identify: Identify) {
  let channel = channels.get(station.id);
  if (!channel) {
    channel = new LiveChannel(station);
    channels.set(station.id, channel);
  }
  return channel.add(listener, identify);
}
