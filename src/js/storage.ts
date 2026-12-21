import { recognizedTrack, type RecognizedTrack, type Station } from './radioTrack';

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

// Keep the server's original deadline across reloads in this tab.
export function getRecognition(station: Station, maxAge: number, diagnostics = false) {
  const key = 'recognition:' + station.id;
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return;
    const saved = JSON.parse(raw);
    const remaining = saved?.until - Date.now();
    const song = recognizedTrack(station, saved, diagnostics);
    if (song && remaining > 0 && remaining <= maxAge) return song;
    sessionStorage.removeItem(key);
  } catch {
    // Missing or unreadable storage falls back to the usual lookup.
  }
}

export function saveRecognition(id: string, song: RecognizedTrack | null, validFor = 0) {
  const key = 'recognition:' + id;
  try {
    if (song) sessionStorage.setItem(key, JSON.stringify({ ...song, until: Date.now() + validFor }));
    else sessionStorage.removeItem(key);
  } catch {
    // Playback and live recognition also work when storage is disabled.
  }
}
