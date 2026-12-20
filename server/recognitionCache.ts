import { getCache } from '@vercel/functions';
import { track, type Station } from '../src/js/radioTrack.js';

// api/identify.py owns the records. Both Vercel SDKs use the same namespace
// and station key. Reading here avoids a Python invocation even on a 202.
export const shazamOnly = process.env.VERCEL_ENV === 'preview';
const cache = getCache({ namespace: shazamOnly ? 'shazam-test-v1' : 'recognition-v1' });

export async function readRecognition(station: Station) {
  if (!process.env.VERCEL) return;
  const entry = await cache.get(station.id) as {
    status?: string;
    missId?: string;
    until?: number;
    song?: { artist?: unknown; title?: unknown } | null;
  } | null;
  if (!entry || typeof entry.until !== 'number' || !Number.isFinite(entry.until)) return;
  // Python stores an absolute Unix timestamp in seconds. Cooldown records
  // outlive their deadline so Python can increase backoff on another 429.
  const remaining = Math.ceil(entry.until * 1000 - Date.now());
  if (remaining <= 0) return;
  switch (entry.status) {
    case '202 Accepted':
      if (remaining <= 26_000) return { status: 202, delay: Math.min(4000, remaining) };
      break;
    case '429 Too Many Requests':
      if (remaining <= 120_000) return { status: 429, delay: remaining };
      break;
    case '502 Bad Gateway':
      if (remaining <= 15_000) return { status: 502, delay: remaining };
      break;
    case '200 OK': {
      if (remaining > 15_000) return;
      const song = track(station, entry.song?.artist, entry.song?.title);
      if (entry.song === null || song) return { status: 200, delay: remaining, song, missId: entry.missId };
    }
  }
}
