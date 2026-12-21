import type stations from '../stations.json';

export type Station = (typeof stations)[number];
export type RadioTrack = { title: string; artist: string };
export type RecognizedTrack = RadioTrack & { timeskew?: number; frequencyskew?: number };

// These public feeds also allow the browser to request the current artwork.
export const artworkFeeds: Record<string, string> = {
  'kiss-fm': 'https://api.kissfm.ro/api/v2/now-playing',
  'magic-fm': 'https://api.magicfm.ro/api/v2/now-playing',
  'rock-fm': 'https://api.rockfm.ro/api/v2/now-playing',
  'fip-radio-france': 'https://api.radiofrance.fr/livemeta/pull/7',
};

const placeholders = new Set([
  'unknown', 'unknownartist', 'unknowntitle', 'reclama', 'publicitate',
  'advertisement', 'radioromania', 'biniliinvinge', 'nowplayinginfogoeshere',
]);

function clean(value: string) {
  return value.replaceAll('&amp;', '&').replace(/&#0?39;/g, "'").replaceAll('&quot;', '"')
    .replaceAll('&nbsp;', ' ').trim().replace(/\s+/g, ' ');
}

function key(text: string) {
  return text.normalize('NFD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

export function matchesTrack(song: RadioTrack, title: unknown, artist: unknown) {
  return typeof title === 'string' && typeof artist === 'string' &&
    key(title) === key(song.title) && key(artist) === key(song.artist);
}

// Describe the text we actually received. A shared artist or title alone
// doesn't establish that two recordings are the same.
export function compareTrackText(radio: RadioTrack, shazam: RadioTrack) {
  const title = key(radio.title) === key(shazam.title);
  const artist = key(radio.artist) === key(shazam.artist);
  if (title && artist) return 'Coincid';
  if (title) return 'Același titlu';
  if (artist) return 'Același artist';
  if (matchesTrack(radio, shazam.artist, shazam.title)) return 'Artist și titlu inversate';
  return 'Titluri diferite';
}

export function track(station: Station, artist: unknown, title: unknown): RadioTrack | null {
  if (typeof artist !== 'string' || typeof title !== 'string') return null;
  const song = { artist: clean(artist), title: clean(title) };
  const brand = key(station.name);
  for (const part of [song.artist, song.title]) {
    const id = key(part);
    if (!id || part.length > 240 || id === brand || id === brand + 'live' ||
        placeholders.has(id) || /%packet|www\.|:\/\//i.test(part)) return null;
  }
  return song;
}

// Use the same validation for Python, a shared cache entry, SSE and the tab cache.
export function recognizedTrack(station: Station, data: unknown, diagnostics: boolean): RecognizedTrack | null {
  if (!data || typeof data !== 'object') return null;
  const fields = data as Record<string, unknown>;
  const song: RecognizedTrack | null = track(station, fields.artist, fields.title);
  if (song && diagnostics) {
    for (const name of ['timeskew', 'frequencyskew'] as const) {
      const value = fields[name];
      if (typeof value === 'number' && Number.isFinite(value)) song[name] = value;
    }
  }
  return song;
}

export function fromLine(station: Station, line: unknown, titleFirst = false): RadioTrack | null {
  if (typeof line !== 'string') return null;
  const parts = clean(line).split(/ [-–—] /);
  if (parts.length >= 3 && key(parts[0]) === key(station.name)) parts.shift();
  if (parts.length < 2) return null;
  if (titleFirst) return track(station, parts.pop(), parts.join(' - '));
  return track(station, parts.shift(), parts.join(' - '));
}

export function parseStreamTitle(station: Station, line: string) {
  // National puts the artist last in ICY, but first on its website.
  return fromLine(station, line, station.id === 'national-fm');
}
