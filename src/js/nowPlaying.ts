import stations from '../stations.json';
import { el, radioSelect } from './dom';
import { updatePlayingTrack } from './mediaSession';
import type { RadioState } from './radioCore';
import { parseStreamTitle, track, type RadioTrack } from './radioTrack';
import { initSelector } from './selector';
import { populateSongSearch } from './songSearch';
import { getRecognition, saveRecognition } from './storage';

const label = el('nowPlayingTrack');
const title = el('trackTitle');
const artist = el('trackArtist');
const trackSource = el('trackSource');
const recognitionInterval = 15_000;
const recognitionDisplayLimit = 90_000;
let recognition: AbortController | undefined;
let nextLookup: number | undefined;
let trackExpiry: number | undefined;
let playingId: string | undefined;
let events: EventSource | undefined;
let timer: number | undefined;
let channel: MessagePort | undefined;
let streamSong: RadioTrack | null | undefined;
let retryStation: string | undefined;

// Only these stations allow both the ICY preflight and the interval header.
const direct = new Set(['kiss-fm', 'magic-fm', 'rock-fm']);

export function prepareStream(url: string) {
  channel?.close();
  channel = undefined;
  streamSong = undefined;
  if (!url) return;
  const station = stations[radioSelect.selectedIndex];
  const worker = navigator.serviceWorker?.controller;
  const bypass = retryStation === station.id;
  retryStation = undefined;
  if (bypass || !worker || !direct.has(station.id) || station.url !== url) return;

  const { port1, port2 } = new MessageChannel();
  channel = port1;
  port1.onmessage = event => {
    if (channel !== port1) return;
    streamSong = event.data === null ? null : parseStreamTitle(station, event.data);
    if (playingId === station.id) sync();
  };
  try {
    worker.postMessage({ type: 'listen-icy', url }, [port2]);
  } catch {
    // A worker update must never prevent the audio element from starting.
    port1.close();
    channel = undefined;
  }
}

// Match the native player's single-line labels: shrink to 75% before truncating.
function fitLines() {
  if (label.hidden) return;
  for (const line of [title, artist]) {
    line.style.fontSize = '';
    if (line.scrollWidth > line.clientWidth) {
      const size = parseFloat(getComputedStyle(line).fontSize);
      // Leave room for glyph rounding when the browser scales the font.
      line.style.fontSize = size * Math.max(0.75, (line.clientWidth - 4) / line.scrollWidth) + 'px';
    }
  }
  title.toggleAttribute('data-clipped', title.scrollWidth > title.clientWidth);
}

function display(songTitle = '', songArtist = '', source: 'radio' | 'shazam' = 'radio') {
  if (songTitle === title.textContent && songArtist === artist.textContent && source === trackSource.dataset.source) return;
  label.hidden = !songTitle || !songArtist;
  title.textContent = songTitle;
  artist.textContent = songArtist;
  trackSource.dataset.source = source;
  trackSource.title = source === 'shazam' ? 'Piesă identificată cu Shazam' : 'Titlu transmis de post';
  trackSource.setAttribute('aria-label', trackSource.title);
  if (playingId) updatePlayingTrack(songTitle, songArtist);
  fitLines();
}

function showRecognition(song: RadioTrack) {
  // Renew even if the song text hasn't changed. A failed sample or rate limit
  // leaves the last match on screen, without extending its display lifetime.
  window.clearTimeout(trackExpiry);
  trackExpiry = window.setTimeout(() => display(), recognitionDisplayLimit);
  display(song.title, song.artist, 'shazam');
}

function resetRecognition() {
  window.clearTimeout(nextLookup);
  window.clearTimeout(trackExpiry);
  recognition?.abort();
  recognition = undefined;
}

function render(songTitle = '', songArtist = '') {
  if (!playingId || !navigator.onLine || (songTitle && songArtist)) {
    if (playingId && songTitle && songArtist) saveRecognition(playingId, null);
    resetRecognition();
    return display(songTitle, songArtist);
  }
  // Empty ICY blocks and SSE reconnects must not restart the timer or erase a match.
  if (recognition) return;
  const station = stations[radioSelect.selectedIndex];
  const cached = getRecognition(station, recognitionInterval);
  if (cached) showRecognition(cached.song);
  else display();
  const controller = new AbortController();
  recognition = controller;

  async function lookup() {
    const started = performance.now();
    let song: RadioTrack | null = null;
    let retryAfter = 0;
    try {
      const response = await fetch('/api/identify?station=' + encodeURIComponent(station.id), {
        method: 'POST', headers: { 'X-Coji-Action': 'identify' },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      });
      retryAfter = Number(response.headers.get('Retry-After')) * 1000;
      if (response.status === 429 && !retryAfter) retryAfter = 30_000;
      if (response.ok && response.status !== 202) {
        const data = await response.json();
        song = track(station, data?.artist, data?.title);
      }
    } catch {
      // Recognition is optional. Playback continues even if the request times out.
    }
    if (controller.signal.aborted) return;
    // Count sample time towards the interval. A shared lookup may already be partway through it.
    const delay = Math.max(1000, retryAfter || recognitionInterval - (performance.now() - started));
    if (song) {
      saveRecognition(station.id, song, delay);
      showRecognition(song);
    }
    nextLookup = window.setTimeout(lookup, delay);
  }

  // Only wait for the first metadata block when there is no fresh match to resume.
  nextLookup = window.setTimeout(lookup, cached?.remaining ?? 5000);
}

initSelector(el('songSearch'), [label], () => {
  if (playingId && title.textContent && artist.textContent) {
    // The station's artwork feed has no entry for a song identified by Shazam.
    const station = trackSource.dataset.source === 'shazam' ? undefined : playingId;
    void populateSongSearch(station, { title: title.textContent, artist: artist.textContent });
    return el('searchSpotify');
  }
});

function listen(id: string) {
  timer = undefined;
  if (!('EventSource' in window)) return;
  const source = new EventSource('/api/now-playing?station=' + encodeURIComponent(id));
  events = source;
  source.onmessage = event => {
    if (events !== source) return;
    window.clearTimeout(timer);
    timer = undefined;
    try {
      const song = JSON.parse(event.data);
      if (typeof song?.title === 'string' && typeof song?.artist === 'string') {
        render(song.title, song.artist);
      } else {
        render();
      }
    } catch {
      render();
    }
  };
  source.onerror = () => {
    if (events !== source) return;
    // Keep the label across a normal SSE renewal. EventSource retries on
    // disconnect, but a failed HTTP response can close it permanently.
    if (source.readyState === EventSource.CLOSED) {
      window.clearTimeout(timer);
      render();
      timer = window.setTimeout(sync, 60_000);
    } else if (timer === undefined) {
      timer = window.setTimeout(() => render(), 10_000);
    }
  };
}

function sync() {
  window.clearTimeout(timer);
  events?.close();
  events = undefined;
  if (!playingId || !navigator.onLine) return render();
  if (streamSong !== undefined) return render(streamSong?.title, streamSong?.artist);
  render();
  const id = playingId;
  if (channel) timer = window.setTimeout(() => listen(id), 750);
  else listen(id);
}

export function updateNowPlaying(state: RadioState) {
  // Retry a failed stream using the native player, even if the worker is active.
  if (state === 'retrying' || state === 'error') retryStation = stations[radioSelect.selectedIndex].id;
  if (state === 'idle') retryStation = undefined;
  const id = state === 'playing' ? stations[radioSelect.selectedIndex].id : undefined;
  if (id === playingId) return;
  resetRecognition();
  playingId = id;
  sync();
}

window.addEventListener('offline', sync);
window.addEventListener('online', sync);
window.addEventListener('resize', fitLines);
