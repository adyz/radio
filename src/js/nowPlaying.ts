import stations from '../stations.json';
import { el, radioSelect } from './dom';
import { updatePlayingTrack } from './mediaSession';
import type { RadioState } from './radioCore';
import { parseStreamTitle, recognizedTrack, track, type RadioTrack, type RecognizedTrack } from './radioTrack';
import { initSelector } from './selector';
import { populateSongSearch } from './songSearch';
import { getRecognition, saveRecognition } from './storage';
import { createComparison } from './trackComparison';

const label = el('nowPlayingTrack');
const title = el('trackTitle');
const artist = el('trackArtist');
const trackSource = el('trackSource');
const comparison = import.meta.env.COJI_COMPARE_TRACKS ? createComparison() : undefined;
let broadcast: RadioTrack | null = null;
let shazamStatus = '';
const maxCacheMs = 15_000;
const recognitionDisplayLimit = 90_000;
const quickReturnMs = 15_000;
type Recognition = { song: RecognizedTrack; until: number; firstMissId?: string };
const recentStations = new Map<string, { match: Recognition; returnUntil: number }>();
let recognition: Recognition | undefined;
let expiryTimer: number | undefined;
let activeStationId: string | undefined;
let loading = false;
let events: EventSource | undefined;
let timer: number | undefined;
let channel: MessagePort | undefined;
let streamSong: RadioTrack | null = null;
let retryStation: string | undefined;

// Only these stations allow both the ICY preflight and the interval header.
const direct = new Set(['kiss-fm', 'magic-fm', 'rock-fm']);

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
    if (activeStationId === station.id) {
      if (comparison) renderComparison();
      else sync();
    }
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

function renderComparison() {
  comparison?.render(Boolean(activeStationId && navigator.onLine), loading, streamSong ?? broadcast ?? undefined,
    recognition?.song, shazamStatus);
}

function display(songTitle = '', songArtist = '', source: 'radio' | 'shazam' = 'radio') {
  if (comparison) return renderComparison();
  if (songTitle === title.textContent && songArtist === artist.textContent && source === trackSource.dataset.source) return;
  label.hidden = !songTitle || !songArtist;
  title.textContent = songTitle;
  artist.textContent = songArtist;
  trackSource.dataset.source = source;
  trackSource.title = source === 'shazam' ? 'Piesă identificată cu Shazam' : 'Titlu transmis de post';
  trackSource.setAttribute('aria-label', trackSource.title);
  if (activeStationId) updatePlayingTrack(songTitle, songArtist);
  fitLines();
}

function clearRecognition() {
  window.clearTimeout(expiryTimer);
  expiryTimer = undefined;
  recognition = undefined;
}

function showRecognition(match: Recognition, restored = false) {
  clearRecognition();
  recognition = match;
  shazamStatus = restored ? 'Ultima potrivire' : '';
  expiryTimer = window.setTimeout(() => {
    clearRecognition();
    shazamStatus = 'Fără potrivire';
    display();
  }, match.until - Date.now());
  display(match.song.title, match.song.artist, 'shazam');
}

function freshRecognition(song: RecognizedTrack): Recognition {
  return { song, until: Date.now() + recognitionDisplayLimit };
}

function showBroadcast(song: RadioTrack | null) {
  if (comparison) {
    broadcast = song;
    return renderComparison();
  }
  if (!song && recognition) return;
  clearRecognition();
  if (activeStationId && song) saveRecognition(activeStationId, null);
  display(song?.title, song?.artist);
}

const triggers = comparison ? [comparison.radio, comparison.shazam] : [label];
initSelector(el('songSearch'), triggers, trigger => {
  if (comparison) {
    const radio = trigger === comparison.radio;
    const song = radio ? streamSong ?? broadcast : recognition?.song;
    if (!activeStationId || !song) return;
    void populateSongSearch(radio ? activeStationId : undefined, song);
    return el('searchSpotify');
  }
  if (activeStationId && title.textContent && artist.textContent) {
    // The station's artwork feed has no entry for a song identified by Shazam.
    const station = trackSource.dataset.source === 'shazam' ? undefined : activeStationId;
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
    if (comparison && data?.source === 'shazam' && data.status) {
      shazamStatus = data.status === 'limited' ? 'Pauză temporară' : 'Indisponibil momentan';
      return renderComparison();
    }
    if (data?.source === 'shazam' && data.matched === false) {
      // Only a second distinct capture can clear the song. SSE may replay the first.
      if (typeof data.missId !== 'string' || !data.missId) return;
      shazamStatus = 'Fără potrivire';
      if (!recognition) return renderComparison();
      recognition.firstMissId ??= data.missId;
      if (recognition.firstMissId === data.missId) {
        shazamStatus = 'Ultima potrivire';
        return renderComparison();
      }
      clearRecognition();
      saveRecognition(id, null);
      return display();
    }
    if (data?.source === 'shazam') {
      const song = recognizedTrack(station, data, Boolean(comparison));
      if (!song) return;
      const ttl = Number(data.validForMs);
      showRecognition(freshRecognition(song));
      if (ttl > 0 && ttl <= maxCacheMs) saveRecognition(id, song, ttl);
    } else {
      showBroadcast(track(station, data?.artist, data?.title));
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
  broadcast = null;
  shazamStatus = 'Se identifică…';
  const id = activeStationId;
  if (!id || !navigator.onLine) {
    clearRecognition();
    return display();
  }
  const recent = recentStations.get(id);
  recentStations.delete(id);
  // Prefer inline ICY. If it only contains branding, use the same SSE
  // fallback as other stations until the stream supplies a real title.
  if (streamSong && !comparison) return showBroadcast(streamSong);
  if (!recognition) {
    if (recent && recent.returnUntil > Date.now()) {
      // Returning to a station isn't another Shazam confirmation.
      showRecognition(recent.match, true);
    } else {
      const cached = getRecognition(stations[radioSelect.selectedIndex], maxCacheMs, Boolean(comparison));
      if (cached) showRecognition(freshRecognition(cached), true);
      else display();
    }
  }
  if (channel && !comparison) timer = window.setTimeout(() => listen(id), 750);
  else listen(id);
}

export function updateNowPlaying(state: RadioState) {
  const selected = stations[radioSelect.selectedIndex]?.id;
  // Retry a failed stream using the native player, even if the worker is active.
  if (state === 'retrying' || state === 'error') retryStation = selected;
  if (state === 'idle') retryStation = undefined;
  // Start metadata alongside the audio connection in the experiment. Keep the
  // same subscription when playback starts, including any title already shown.
  loading = Boolean(comparison && state === 'loading');
  const id = state === 'playing' || loading ? selected : undefined;
  if (id === activeStationId) {
    if (comparison && id) renderComparison();
    return;
  }
  // The machine selects the new station before prepareStream closes the old port.
  if (loading) streamSong = null;
  // The lookup cache can expire while the last confirmed song is still on screen.
  // Remember it only for short station switches in this page, never across reloads.
  if (activeStationId && activeStationId !== selected && recognition) {
    recentStations.set(activeStationId, {
      match: recognition,
      returnUntil: Math.min(recognition.until, Date.now() + quickReturnMs),
    });
  }
  clearRecognition();
  activeStationId = id;
  sync();
}

window.addEventListener('offline', sync);
window.addEventListener('online', sync);
window.addEventListener('resize', fitLines);
