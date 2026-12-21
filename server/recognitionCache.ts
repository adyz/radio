import { getCache } from '@vercel/functions';
import { track, type Station } from '../src/js/radioTrack.js';

// api/identify.py owns the records. Both Vercel SDKs use the same namespace
// and station key. Reading here avoids a Python invocation even on a 202.
const cache = getCache({ namespace: 'recognition-v1' });

// Both the regional record and Python's Redis read use the original
// confirmation deadline. Never trust a cached object as an SSE payload.
export function readDisplay(station: Station, value: unknown) {
  const data = value as {
    expiresAt: number; song?: { artist?: unknown; title?: unknown };
    captureId?: string; firstMissId?: string; cleared?: boolean; missId?: string;
  } | null;
  if (!data || !Number.isSafeInteger(data.expiresAt)) return;
  const remaining = data.expiresAt - Date.now();
  if (remaining <= 0 || remaining > 90_000) return;
  const { expiresAt, captureId, firstMissId, missId } = data;
  if (data.cleared && typeof missId === 'string' && missId) return { expiresAt, missId };
  const song = track(station, data.song?.artist, data.song?.title);
  if (song && typeof captureId === 'string' && captureId) {
    return { expiresAt, song, captureId, firstMissId: typeof firstMissId === 'string' ? firstMissId : undefined };
  }
}

export async function readRecognition(station: Station) {
  if (!process.env.VERCEL) return;
  const entry = await cache.get(station.id) as {
    status?: string;
    captureId?: string;
    missId?: string;
    until?: number;
    nextAt?: number;
    display?: unknown;
    song?: { artist?: unknown; title?: unknown } | null;
  } | null;
  if (!entry || typeof entry.until !== 'number' || !Number.isFinite(entry.until)) return;
  // Completed captures can expire for replay before the next lookup is due.
  const now = Date.now();
  const display = readDisplay(station, entry.display);
  const remaining = Math.ceil(entry.until * 1000 - now);
  const delay = Math.ceil((entry.nextAt ?? entry.until) * 1000 - now);
  if (entry.status === '200 OK' && entry.nextAt !== undefined) {
    if (!Number.isFinite(entry.nextAt) || delay <= 0 || delay > 35_000 || delay < remaining) return;
    if (remaining <= 0) return { status: 202, delay, display };
  }
  if (remaining <= 0) return;
  switch (entry.status) {
    case '202 Accepted':
      if (remaining <= 26_000) return { status: 202, delay: Math.min(2000, remaining), display };
      break;
    case '429 Too Many Requests':
      if (remaining <= 120_000) return { status: 429, delay: remaining, display };
      break;
    case '502 Bad Gateway':
      if (remaining <= 35_000) return { status: 502, delay: remaining, display };
      break;
    case '200 OK': {
      if (remaining > 15_000) return;
      const song = track(station, entry.song?.artist, entry.song?.title);
      if (entry.song === null || song) {
        return { status: 200, delay, validForMs: remaining, song, missId: entry.missId, captureId: entry.captureId, display };
      }
    }
  }
}
