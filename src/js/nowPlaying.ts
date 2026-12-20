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
const maxCacheMs = 15_000;
const recognitionDisplayLimit = 90_000;
let trackExpiry: number | undefined;
let firstMiss: string | undefined;
let playingId: string | undefined;
let events: EventSource | undefined;
let timer: number | undefined;
let channel: MessagePort | undefined;
let streamSong: RadioTrack | null = null;
let retryStation: string | undefined;

// Only these stations allow both the ICY preflight and the interval header.
const direct = new Set<string>(import.meta.env.VITE_SHAZAM_ONLY ? [] : ['kiss-fm', 'magic-fm', 'rock-fm']);

export function prepareStream(url: string) {
  channel?.close();
  channel = undefined;
  streamSong = null;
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
    const next = event.data === null ? null : parseStreamTitle(station, event.data);
    if (!next && streamSong === null) return;
    streamSong = next;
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

function clearExpiry() {
  window.clearTimeout(trackExpiry);
  trackExpiry = undefined;
  firstMiss = undefined;
}

function showRecognition(song: RadioTrack) {
  // SSE reconfirmations renew the deadline even if the text hasn't changed.
  clearExpiry();
  trackExpiry = window.setTimeout(() => {
    trackExpiry = undefined;
    display();
  }, recognitionDisplayLimit);
  display(song.title, song.artist, 'shazam');
}

function showBroadcast(song: RadioTrack | null) {
  if (!song && trackExpiry !== undefined) return;
  clearExpiry();
  if (playingId && song) saveRecognition(playingId, null);
  display(song?.title, song?.artist);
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
  const station = stations[radioSelect.selectedIndex];
  const source = new EventSource('/api/now-playing?station=' + encodeURIComponent(id));
  events = source;
  source.onmessage = event => {
    if (events !== source) return;
    window.clearTimeout(timer);
    timer = undefined;
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    // A bare null is only the broadcaster's empty metadata (also on SSE
    // reconnect). Only an explicit Shazam miss invalidates a recognition.
    if (data?.source === 'shazam' && data.matched === false) {
      // Allow one unidentified passage without renewing the 90-second limit.
      // A replay of the same capture after reconnect isn't a second miss.
      if (import.meta.env.VITE_SHAZAM_ONLY && trackExpiry !== undefined && data.missId &&
          (!firstMiss || firstMiss === data.missId)) {
        firstMiss = data.missId;
        return;
      }
      clearExpiry();
      saveRecognition(id, null);
      return display();
    }
    const song = track(station, data?.artist, data?.title);
    if (song && data.source === 'shazam') {
      const ttl = Number(data.validForMs);
      if (ttl > 0 && ttl <= maxCacheMs) saveRecognition(id, song, ttl);
      showRecognition(song);
    } else {
      showBroadcast(song);
    }
  };
  source.onerror = () => {
    if (events !== source) return;
    // EventSource renews normal SSE disconnects on its own. A failed
    // HTTP response can close it permanently and needs an explicit retry.
    if (source.readyState === EventSource.CLOSED) {
      window.clearTimeout(timer);
      showBroadcast(null);
      timer = window.setTimeout(() => listen(id), 60_000);
    } else if (timer === undefined) {
      timer = window.setTimeout(() => showBroadcast(null), 10_000);
    }
  };
}

function sync() {
  window.clearTimeout(timer);
  timer = undefined;
  events?.close();
  events = undefined;
  const id = playingId;
  if (!id || !navigator.onLine) {
    clearExpiry();
    return display();
  }
  // Prefer inline ICY. If it only contains branding, use the same SSE
  // fallback as other stations until the stream supplies a real title.
  if (streamSong) return showBroadcast(streamSong);
  if (trackExpiry === undefined) {
    const cached = getRecognition(stations[radioSelect.selectedIndex], maxCacheMs);
    if (cached) showRecognition(cached);
    else display();
  }
  if (channel) timer = window.setTimeout(() => listen(id), 750);
  else listen(id);
}

export function updateNowPlaying(state: RadioState) {
  // Retry a failed stream using the native player, even if the worker is active.
  if (state === 'retrying' || state === 'error') retryStation = stations[radioSelect.selectedIndex].id;
  if (state === 'idle') retryStation = undefined;
  const id = state === 'playing' ? stations[radioSelect.selectedIndex].id : undefined;
  if (id === playingId) return;
  clearExpiry();
  playingId = id;
  sync();
}

window.addEventListener('offline', sync);
window.addEventListener('online', sync);
window.addEventListener('resize', fitLines);
