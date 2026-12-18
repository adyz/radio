import stations from '../stations.json';
import { el, radioSelect } from './dom';
import { updatePlayingTrack } from './mediaSession';
import type { RadioState } from './radioCore';
import { parseStreamTitle, track, type RadioTrack } from './radioTrack';
import { initSelector } from './selector';
import { populateSongSearch } from './songSearch';

const label = el('nowPlayingTrack');
const title = el('trackTitle');
const artist = el('trackArtist');
const identify = el<HTMLButtonElement>('identifySong');
const prompt = identify.querySelector('span')!;
const initialPrompt = prompt.textContent;
let revealButton: number | undefined;
let recognition: AbortController | undefined;
let expiry: number | undefined;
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

function display(songTitle = '', songArtist = '') {
  identify.hidden = !playingId || !navigator.onLine || revealButton !== undefined || !!(songTitle && songArtist);
  if (songTitle === title.textContent && songArtist === artist.textContent) return;
  label.hidden = !songTitle || !songArtist;
  title.textContent = songTitle;
  artist.textContent = songArtist;
  if (playingId) updatePlayingTrack(songTitle, songArtist);
  fitLines();
}

function resetRecognition() {
  if (!recognition) return;
  recognition.abort();
  recognition = undefined;
  window.clearTimeout(expiry);
  identify.disabled = false;
  prompt.textContent = initialPrompt;
}

function render(songTitle = '', songArtist = '') {
  // Empty ICY/SSE updates must not erase a manual match. A real broadcast title wins.
  if (recognition && (!songTitle || !songArtist)) return;
  resetRecognition();
  display(songTitle, songArtist);
}

identify.addEventListener('click', async () => {
  const station = stations[radioSelect.selectedIndex];
  if (identify.hidden || recognition || station.id !== playingId) return;
  const request = new AbortController();
  recognition = request;
  identify.disabled = true;
  prompt.textContent = 'Identific piesa…';
  try {
    const response = await fetch('/api/identify?station=' + encodeURIComponent(station.id), {
      method: 'POST', headers: { 'X-Coji-Action': 'identify' },
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(35_000)]),
    });
    const data = response.ok ? await response.json() : null;
    if (recognition !== request) return;
    const song = track(station, data?.artist, data?.title);
    if (song) {
      display(song.title, song.artist);
      expiry = window.setTimeout(() => {
        resetRecognition();
        display();
      }, 60_000);
      return;
    }
    prompt.textContent = response.status === 429 ? 'Încearcă din nou mai târziu'
      : response.ok ? 'Piesă nerecunoscută' : 'Identificare indisponibilă';
  } catch {
    if (recognition !== request) return;
    prompt.textContent = 'Identificare indisponibilă';
  }
  expiry = window.setTimeout(resetRecognition, 5000);
});

initSelector(el('songSearch'), [label], () => {
  if (playingId && title.textContent && artist.textContent) {
    // The station's artwork feed has no entry for a manually identified song.
    void populateSongSearch(recognition ? undefined : playingId, { title: title.textContent, artist: artist.textContent });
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
  if (!playingId || !navigator.onLine) {
    resetRecognition();
    return render();
  }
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
  window.clearTimeout(revealButton);
  revealButton = undefined;
  playingId = id;
  // Give the first metadata block a chance to arrive before showing the button.
  if (id && !streamSong) {
    revealButton = window.setTimeout(() => {
      revealButton = undefined;
      if (label.hidden && navigator.onLine) identify.hidden = false;
    }, 1500);
  }
  sync();
}

window.addEventListener('offline', sync);
window.addEventListener('online', sync);
window.addEventListener('resize', fitLines);
