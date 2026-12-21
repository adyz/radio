import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import config from '../vercel.json';
import stations from './stations.json';
import { artworkFeeds } from './js/radioTrack';

const headers = config.headers.find(rule => rule.source === '/(.*)').headers;
const policy = headers.find(header => header.key === 'Content-Security-Policy-Report-Only').value;
const directives = new Map(policy.split(';').map(directive => {
  const [name, ...sources] = directive.trim().split(/\s+/);
  return [name, sources];
}));

test('the analytics bootstrap matches the script hash without allowing arbitrary inline scripts', () => {
  const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, script]) =>
    "'sha256-" + createHash('sha256').update(script).digest('base64') + "'");
  expect(directives.get('script-src').filter(source => source.startsWith("'sha256-"))).toEqual(hashes);
  expect(directives.get('script-src')).not.toContain("'unsafe-inline'");
});

test('the media player, worker and artwork requests have matching CSP sources', () => {
  for (const { url } of stations) {
    const origin = new URL(url).origin;
    expect(directives.get('media-src')).toContain(origin);
    expect(directives.get('connect-src')).toContain(origin);
  }
  for (const feed of Object.values(artworkFeeds)) {
    expect(directives.get('connect-src')).toContain(new URL(feed).origin);
  }
  expect(directives.get('media-src')).toContain('blob:');
  expect(directives.get('worker-src')).toContain("'self'");
  expect(directives.get('connect-src')).toContain("'self'");
});
