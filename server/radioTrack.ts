import { track, fromLine, type RadioTrack, type Station } from '../src/js/radioTrack.js';

export const feeds: Record<string, string> = {
  'kiss-fm': 'https://api.kissfm.ro/api/v2/now-playing',
  'magic-fm': 'https://api.magicfm.ro/api/v2/now-playing',
  'rock-fm': 'https://api.rockfm.ro/api/v2/now-playing',
  'virgin-radio-romania': 'https://virginradio.ro/track_info.json',
  'europa-fm': 'https://www.europafm.ro/track_info.json',
  'profm': 'https://www.profm.ro/api-current-song/2918',
  'dance-fm': 'https://www.dancefm.ro/api-current-song/2934',
  'radio-guerrilla': 'https://www.guerrillaradio.ro/wp-admin/admin-ajax.php?action=get_latest_songs',
  'digi-fm': 'https://www.digifm.ro/',
  'national-fm': 'https://www.nationalfm.ro/asculta-online',
  'fip-radio-france': 'https://api.radiofrance.fr/livemeta/pull/7'
};

function recent(timestamp: number, now: number) {
  return timestamp >= now - 900_000 && timestamp <= now + 60_000;
}

// ProFM and Dance FM publish local wall time without an offset. Check both
// possible offsets against Bucharest time, independent of the server timezone.
const bucharest = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Bucharest', dateStyle: 'short', timeStyle: 'medium',
});
function recentLocal(timestamp: string, now: number) {
  return ['+02:00', '+03:00'].some(offset => {
    const time = Date.parse(timestamp.replace(' ', 'T') + offset);
    return recent(time, now) && bucharest.format(time) === timestamp;
  });
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

export function parseFeed(station: Station, text: string, now = Date.now()): RadioTrack | null {
  // Only read the explicitly marked live field, never charts or song history.
  if (station.id === 'digi-fm') {
    return fromLine(station, /<span\s+class="stream-track"[^>]*>([^<]+)<\/span>/.exec(text)?.[1]);
  }
  if (station.id === 'national-fm') {
    return fromLine(station, /class="[^"]*\blive-stamp">LIVE<\/b>\s*<b>([^<]+)<\/b>/.exec(text)?.[1]);
  }

  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  const root = object(value);
  const first = object(Array.isArray(root.songs) ? root.songs[0] : null);
  switch (station.id) {
    case 'kiss-fm':
    case 'magic-fm':
    case 'rock-fm': {
      if (!Array.isArray(root.data)) return null;
      const row = object(root.data.find(item => object(item).stream_id === 1));
      const song = object(row.track);
      if (song.is_song !== true) return null;
      if (typeof row.updated_at === 'string' && !recent(Date.parse(row.updated_at), now)) return null;
      return track(station, song.artist, song.title);
    }
    case 'virgin-radio-romania':
    case 'europa-fm':
      return track(station, first.artist, first.track);
    case 'profm':
    case 'dance-fm':
      if (root.success !== true) return null;
      if (typeof first.cr_date === 'string' && !recentLocal(first.cr_date, now)) return null;
      return fromLine(station, first.song);
    case 'radio-guerrilla': {
      const song = object(Array.isArray(value) ? value[0] : null);
      if (Number(song.interval) > 900) return null;
      return track(station, song.artist, song.titlu);
    }
    case 'fip-radio-france': {
      const time = now / 1000;
      let latest = -Infinity;
      let current: RadioTrack | null = null;
      for (const step of Object.values(object(root.steps))) {
        const { embedType, start, end, highlightedArtists, authors, title } = object(step);
        if (embedType !== 'song' || typeof start !== 'number' || typeof end !== 'number' ||
            start > time || time >= end || start <= latest) continue;
        latest = start;
        const artists = Array.isArray(highlightedArtists) && highlightedArtists.every(a => typeof a === 'string')
          ? highlightedArtists.join(', ') : authors;
        current = track(station, artists, title);
      }
      return current;
    }
    default:
      return null;
  }
}
