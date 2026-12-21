import { track, type RadioTrack, type Station } from './radioTrack';

const LAST_INDEX_KEY = 'lastRadioIndex';

export function getStoredStationIndex(stationCount: number): number | null {
  const parsed = Number.parseInt(localStorage.getItem(LAST_INDEX_KEY) ?? '', 10);
  if (!Number.isInteger(parsed)) return null;
  if (parsed < 0 || parsed >= stationCount) return null;
  return parsed;
}

export function saveLastIndex(index: number): void {
  localStorage.setItem(LAST_INDEX_KEY, String(index));
}

export type Recognition = {
  song: RadioTrack; until: number; cacheUntil: number; captureId?: string; firstMissId?: string;
};

// Reloading must respect both the short session cache and the remaining
// lifetime of the song on screen.
export function getRecognition(station: Station, maxAge: number, displayLimit: number): Recognition | undefined {
  const key = 'recognition:' + station.id;
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return;
    const saved = JSON.parse(raw);
    const now = Date.now();
    const cacheUntil = saved?.until;
    const until = saved?.displayUntil ?? cacheUntil;
    const song = track(station, saved?.artist, saved?.title);
    if (song && Number.isFinite(cacheUntil) && cacheUntil > now && cacheUntil <= now + maxAge &&
        Number.isFinite(until) && until > now && until <= now + displayLimit) {
      return { song, cacheUntil, until, captureId: saved.captureId, firstMissId: saved.firstMissId };
    }
    sessionStorage.removeItem(key);
  } catch {
    // Missing or unreadable storage falls back to the usual lookup.
  }
}

export function saveRecognition(id: string, match: Recognition | null) {
  const key = 'recognition:' + id;
  try {
    if (match && match.cacheUntil > Date.now()) {
      const { song, cacheUntil, until, captureId, firstMissId } = match;
      sessionStorage.setItem(key, JSON.stringify({ ...song, until: cacheUntil, displayUntil: until, captureId, firstMissId }));
    } else sessionStorage.removeItem(key);
  } catch {
    // Playback and live recognition also work when storage is disabled.
  }
}
