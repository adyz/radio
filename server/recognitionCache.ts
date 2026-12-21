import { getCache } from '@vercel/functions';
import { track, type Station } from '../src/js/radioTrack.js';

// api/identify.py owns the records. Both Vercel SDKs use the same namespace
// and station key. Reading here avoids a Python invocation even on a 202.
const cache = getCache({ namespace: 'recognition-v1' });

export async function readRecognition(station: Station) {
  if (!process.env.VERCEL) return;
  const entry = await cache.get(station.id) as {
    status?: string;
    captureId?: string;
    missId?: string;
    until?: number;
    nextAt?: number;
    song?: { artist?: unknown; title?: unknown } | null;
  } | null;
  if (!entry || typeof entry.until !== 'number' || !Number.isFinite(entry.until)) return;
  // Completed captures can expire for replay before the next lookup is due.
  const now = Date.now();
  const remaining = Math.ceil(entry.until * 1000 - now);
  const delay = Math.ceil((entry.nextAt ?? entry.until) * 1000 - now);
  if (entry.status === '200 OK' && entry.nextAt !== undefined) {
    if (!Number.isFinite(entry.nextAt) || delay <= 0 || delay > 35_000 || delay < remaining) return;
    if (remaining <= 0) return { status: 202, delay };
  }
  if (remaining <= 0) return;
  switch (entry.status) {
    case '202 Accepted':
      if (remaining <= 26_000) return { status: 202, delay: Math.min(2000, remaining) };
      break;
    case '429 Too Many Requests':
      if (remaining <= 120_000) return { status: 429, delay: remaining };
      break;
    case '502 Bad Gateway':
      if (remaining <= 35_000) return { status: 502, delay: remaining };
      break;
    case '200 OK': {
      if (remaining > 15_000) return;
      const song = track(station, entry.song?.artist, entry.song?.title);
      if (entry.song === null || song) {
        return { status: 200, delay, validForMs: remaining, song, missId: entry.missId, captureId: entry.captureId };
      }
    }
  }
}
