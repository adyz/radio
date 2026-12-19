import type { IncomingMessage, ServerResponse } from 'node:http';
import stations from '../src/stations.json' with { type: 'json' };
import { subscribe } from '../server/nowPlaying.js';
import { recognizer, subscribeLive } from '../server/liveTrack.js';

// Shared by the Vercel function and Vite's development and preview servers.
export default async function nowPlaying(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('Cache-Control', 'no-store, no-transform');
  if (req.method !== 'GET') {
    res.writeHead(405, { Allow: 'GET' }).end();
    return;
  }
  const id = new URLSearchParams(req.url?.split('?')[1]).get('station');
  const station = stations.find(item => item.id === id);
  if (!station) {
    res.writeHead(400).end();
    return;
  }

  const live = req.headers.accept?.includes('text/event-stream');
  if (live && req.headers['sec-fetch-site'] === 'cross-site') {
    res.writeHead(403).end();
    return;
  }
  res.setHeader('Content-Type', live ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8');
  if (live) res.write('retry: 3000\n\n');

  // Finish before the 300s Hobby limit. EventSource reconnects on EOF.
  let unsubscribe: (() => void) | undefined;
  const heartbeat = live ? setInterval(() => res.write(': keep-alive\n\n'), 25_000) : undefined;
  try {
    await new Promise<void>(resolve => {
      const timeout = setTimeout(finish, live ? 285_000 : 10_000);
      function finish() {
        clearTimeout(timeout);
        resolve();
      }
      res.once('close', finish);
      req.once('aborted', finish);
      if (live) {
        unsubscribe = subscribeLive(station, song => {
          if (!res.destroyed && !res.writableEnded) res.write('data: ' + JSON.stringify(song) + '\n\n');
        }, recognizer(req.headers.host, req.headers.cookie));
      } else {
        unsubscribe = subscribe(station, song => {
          if (res.destroyed || res.writableEnded) return;
          res.end(JSON.stringify(song));
          finish();
        });
      }
    });
  } finally {
    clearInterval(heartbeat);
    unsubscribe?.();
    if (!res.destroyed && !res.writableEnded) res.end(live ? '' : 'null');
  }
}
