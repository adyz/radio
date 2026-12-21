import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { test as base, expect } from '@playwright/test';
import { createServer } from 'vite';
import { serveHls } from './hls.js';

// Each scenario runs its own app and Python process. No test hooks in the deployed player.
const test = base.extend({
  interval: 2,
  compare: false,
  radio: async ({ interval, compare }, use) => {
    const python = existsSync('.venv/bin/python') ? '.venv/bin/python' : 'python3';
    const previousSecret = process.env.COJI_IDENTIFY_SECRET;
    const previousCompare = process.env.COJI_COMPARE_TRACKS;
    process.env.COJI_COMPARE_TRACKS = compare ? '1' : '0';
    process.env.COJI_IDENTIFY_SECRET = randomBytes(32).toString('hex');
    const child = spawn(python, ['-m', 'e2e.shazam_server', String(interval)], { stdio: ['pipe', 'pipe', 'inherit'] });
    const output = createInterface({ input: child.stdout });
    const captures = [];
    const fetch = globalThis.fetch;
    let app;
    try {
      const port = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', () => reject(new Error('Shazam fixture failed to start. Install requirements.txt first.')));
        output.once('line', resolve);
      });
      output.on('line', line => {
        if (line.startsWith('capture ')) captures.push(line.slice('capture '.length));
      });

      // Only Europa FM supplies metadata. Keep the actual Node -> Python HTTP
      // request, including the station, method, headers and cancellation.
      globalThis.fetch = (url, options) => {
        const target = new URL(url);
        if (target.origin === 'http://127.0.0.1:8765' && target.pathname === '/api/identify') {
          target.port = port;
          return fetch(target, options);
        }
        if (target.href === 'https://www.europafm.ro/track_info.json') {
          return Promise.resolve(Response.json({ songs: [{ artist: 'Europa', track: 'De la post' }] }));
        }
        return Promise.resolve(new Response(null, { status: 503 }));
      };
      app = await createServer({
        logLevel: 'error', cacheDir: 'node_modules/.vite-shazam',
        server: { host: '127.0.0.1', port: 0, hmr: false },
      });
      await app.listen();
      await use({
        url: app.resolvedUrls.local[0], captures,
        reply(station, song, skew = 0, frequency = 0) {
          const answer = song ? {
            matches: [{ timeskew: skew, frequencyskew: frequency }],
            track: { subtitle: song.artist, title: song.title },
          } : { matches: [] };
          child.stdin.write(JSON.stringify([station.id, answer]) + '\n');
        },
      });
    } finally {
      if (previousCompare === undefined) delete process.env.COJI_COMPARE_TRACKS;
      else process.env.COJI_COMPARE_TRACKS = previousCompare;
      if (previousSecret === undefined) delete process.env.COJI_IDENTIFY_SECRET;
      else process.env.COJI_IDENTIFY_SECRET = previousSecret;
      child.kill();
      try { await app?.close(); } finally { globalThis.fetch = fetch; }
    }
  },
});

// Never let a service worker bypass the local test audio supplied by page.route.
test.use({ serviceWorkers: 'block' });

const catalog = JSON.parse(readFileSync('src/stations.json', 'utf8'));
const stations = ['radio-pro-b-romania', 'vanilla-radio-deep', 'urban-fm', 'vanilla-radio-fresh']
  .map(id => catalog.find(station => station.id === id));
const [pro, vanilla] = stations;
// Repeat the MP3 frames without the fixture's empty 10-byte ID3 header.
// The audio clock must advance continuously, even with eight background tabs.
const audio = Buffer.concat(Array(50).fill(readFileSync('src/public/sounds/test-tone.mp3').subarray(10)));

async function tune(page, station) {
  await page.getByRole('button', { name: 'Alege postul de radio' }).click();
  await page.getByRole('option', { name: station.name, exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pauză' })).toBeVisible();
  await expect(page.locator('#player')).toHaveJSProperty('currentSrc', station.url);
}

async function listen(page, radio, station) {
  // Observe the browser's real EventSource, including transient wrong titles.
  const network = await page.context().newCDPSession(page);
  await network.send('Network.enable');
  const events = [];
  network.on('Network.eventSourceMessageReceived', ({ data }) => {
    const song = JSON.parse(data);
    if (song?.artist) events.push({ artist: song.artist, title: song.title });
    if (song?.matched === false) events.push(song);
  });
  await page.route(/^https:/, route => {
    const url = route.request().url();
    if (url.endsWith('.m3u8') || url.includes('/accs3/fip/test-tone-')) return serveHls(route);
    if (route.request().resourceType() === 'media') {
      return route.fulfill({ contentType: 'audio/mpeg', body: audio });
    }
    return route.abort();
  });
  await page.goto(radio.url);
  await tune(page, station);
  return events;
}

async function expectSong(page, station, song, sourceLabel = 'Piesă identificată cu Shazam') {
  const title = song ? station.name + ' | ' + song.artist + ' – ' + song.title : station.name;
  await expect(page).toHaveTitle(title, { timeout: 15_000 });
  await expect(page.locator('#trackArtist')).toHaveText(song?.artist ?? '');
  await expect(page.locator('#trackTitle')).toHaveText(song?.title ?? '');
  const source = page.getByRole('img', { name: sourceLabel });
  if (song) {
    await expect(source).toBeVisible();
    await expect(page.locator('#trackArtist')).toBeVisible();
    await expect(page.locator('#trackTitle')).toBeVisible();
  } else {
    await expect(source).toBeHidden();
    await expect(page.locator('#nowPlayingTrack')).toBeHidden();
  }
  expect(await page.evaluate(() => {
    const { title, artist } = navigator.mediaSession.metadata;
    return [title, artist];
  })).toEqual([station.name, song ? song.title + ' – ' + song.artist : 'Coji Radio Player']);
}

test('keeps eight listeners on four stations isolated across two rounds of Shazam replies', async ({ browser, radio }) => {
  test.setTimeout(60_000);
  const pages = await Promise.all(Array.from({ length: 8 }, () => browser.newPage({ serviceWorkers: 'block' })));
  try {
    const listeners = await Promise.all(pages.map(async (page, index) => {
      const station = stations[index % stations.length];
      return { page, station, events: await listen(page, radio, station), expected: [] };
    }));
    for (const round of [1, 2]) {
      await expect.poll(() => radio.captures.length, { timeout: 15_000 }).toBe(stations.length * round);
      expect(radio.captures.slice(-stations.length).sort()).toEqual(stations.map(s => s.id).sort());
      // Gate the replies independently of the order in which requests arrive.
      for (const station of round === 1 ? stations : [...stations].reverse()) {
        const song = { artist: 'Artist ' + station.id, title: 'Piesa ' + round + ' / ' + station.id };
        radio.reply(station, song);
        await Promise.all(listeners.filter(l => l.station === station).map(async listener => {
          listener.expected.push(song);
          await expectSong(listener.page, station, song);
        }));
      }
      for (const listener of listeners) expect(listener.events).toEqual(listener.expected);
    }
  } finally {
    await Promise.all(pages.map(page => page.close()));
  }
});

test.describe('a second listener on a warm cache', () => {
  test.use({ interval: 15 });

  test('replays the same song to a new browser without a second capture', async ({ browser, page, radio }) => {
    const second = await browser.newPage({ serviceWorkers: 'block' });
    try {
      const song = { artist: 'Artist', title: 'Piesa din cache' };
      await listen(page, radio, pro);
      radio.reply(pro, song);
      await expectSong(page, pro, song);
      const events = await listen(second, radio, pro);
      await expectSong(second, pro, song);
      expect(events).toEqual([song]);
      expect(radio.captures).toEqual([pro.id]);
    } finally {
      await second.close();
    }
  });
});

test('uses broadcaster metadata on Europa FM while only Pro-B needs Shazam', async ({ page, context, radio }) => {
  const europa = catalog.find(station => station.id === 'europa-fm');
  const feed = { artist: 'Europa', title: 'De la post' };
  const match = { artist: 'DJ', title: 'Remix' };
  const events = await listen(page, radio, europa);
  await expectSong(page, europa, feed, 'Titlu transmis de post');
  const second = await context.newPage();
  await listen(second, radio, pro);
  radio.reply(pro, match);
  await expectSong(second, pro, match);
  await expectSong(page, europa, feed, 'Titlu transmis de post');
  expect(events).toEqual([feed]);
  expect(radio.captures).toEqual([pro.id]);
});

test.describe('Radio and Shazam comparison', () => {
  test.use({ compare: true, interval: 15 });

  test('shows the radio title before audio is ready and reuses the same SSE connection', async ({ page, radio }) => {
    const europa = catalog.find(station => station.id === 'europa-fm');
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const requests = [];
    page.on('request', request => {
      if (request.resourceType() === 'eventsource') requests.push(request.url());
    });
    await page.route(/^https:/, async route => {
      if (route.request().url() !== europa.url) return route.abort();
      await held;
      return route.fulfill({ contentType: 'audio/mpeg', body: audio });
    });
    await page.goto(radio.url);
    await page.locator('#nextButton').click();
    try {
      await expect(page.locator('#compareRadio .source-title')).toHaveText('De la post');
      await expect(page.locator('#stopButton')).toBeVisible();
      await expect(page).toHaveTitle(/Se încarcă.*Europa FM/);
      await expect(page.locator('#loadingMsg')).toBeVisible();
      const radioBox = await page.locator('#compareRadio').boundingBox();
      expect(radioBox.y + radioBox.height).toBeLessThan((await page.locator('#loadingMsg').boundingBox()).y);
    } finally {
      release();
    }
    await expect(page.locator('#pauseButton')).toBeVisible();
    await expect(page).toHaveTitle('Europa FM | Europa – De la post');
    expect(requests).toHaveLength(1);
    radio.reply(europa, null);
  });

  test('keeps Shazam running beside a live radio title and searches either song', async ({ page, radio }) => {
    const europa = catalog.find(station => station.id === 'europa-fm');
    const events = await listen(page, radio, europa);
    const song = { artist: 'DJ', title: 'Remix' };
    // Hold back Shazam until the real radio path has already rendered the title.
    await expect(page.locator('#compareRadio')).toContainText('De la post');
    await expect(page.locator('#compareShazam')).toBeDisabled();
    await expect(page).toHaveTitle('Europa FM | Europa – De la post');
    await expect.poll(() => radio.captures, { timeout: 3500 }).toEqual([europa.id]);
    radio.reply(europa, song, 0.04842758, -0.00273484);
    await expect(page.locator('#compareShazam')).toContainText('Remix', { timeout: 15_000 });
    await expect(page.locator('#shazamDiagnostics')).toHaveText(/Tempo \+4,843\s*% · Frecvență -0,273\s*%/);
    await expect(page.locator('#comparisonResult')).toHaveText('Titluri diferite');
    await expect(page).toHaveTitle('Europa FM | Europa – De la post');
    expect(events).toEqual([{ artist: 'Europa', title: 'De la post' }, song]);
    expect(radio.captures).toEqual([europa.id]);
    for (const [source, title] of [['Radio', 'De la post'], ['Shazam', 'Remix']]) {
      await page.locator('#compare' + source).click();
      await expect(page.locator('#searchTitle')).toHaveText(title);
      await page.keyboard.press('Escape');
    }
    await page.locator('#pauseButton').click();
    await expect(page.locator('#trackComparison')).toBeHidden();
  });

  test('shows the first available title and restores Shazam diagnostics on a quick return', async ({ page, radio }) => {
    await listen(page, radio, pro);
    radio.reply(pro, { artist: 'A', title: 'Pro-B remix' }, 0, 0.013);
    const info = page.locator('#shazamDiagnostics');
    await expect(page).toHaveTitle('Radio Pro-B România | A – Pro-B remix');
    await expect(info).toHaveText(/Tempo 0\s*% · Frecvență \+1,3\s*%/);
    await tune(page, catalog.find(s => s.id === 'europa-fm'));
    await expect(page.locator('#compareRadio')).toContainText('De la post');
    await expect(info).toBeEmpty();
    await tune(page, pro);
    await expect(page.locator('#compareShazam')).toContainText('Pro-B remix', { timeout: 1000 });
    await expect(info).toHaveText(/Tempo 0\s*% · Frecvență \+1,3\s*%/);
    await expect(page.locator('#compareRadio')).toBeDisabled();
    await expect(page.locator('#comparisonResult')).toBeEmpty();
  });

  test('keeps the columns separate across the whole catalog on a small screen', async ({ page, radio }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 320, height: 640 });
    await page.addInitScript(() => {
      window.sources = [];
      window.EventSource = class {
        constructor(url) {
          this.station = new URL(url, location.href).searchParams.get('station');
          window.sources.push(this);
        }
        close() { this.closed = true; }
        send(data) { this.onmessage({ data: JSON.stringify(data) }); }
      };
    });
    await listen(page, radio, catalog[0]);
    const left = page.locator('#compareRadio'), right = page.locator('#compareShazam');
    for (const [index, station] of catalog.entries()) {
      if (index) await page.locator('#nextButton').click();
      await page.waitForFunction(id => window.sources.at(-1)?.station === id, station.id, { timeout: 5000 });
      await expect(page.locator('#pauseButton')).toBeVisible();
      await expect(left).toBeDisabled();
      await expect(right).toBeDisabled();
      await page.evaluate(id => {
        const source = window.sources.at(-1);
        source.send({ artist: 'A', title: 'R ' + id });
        source.send({ artist: 'B', title: 'S ' + id, source: 'shazam', validForMs: 1000 });
        window.sources.at(-2)?.send({ artist: 'Old', title: 'Late event' });
      }, station.id);
      await expect(left.locator('.source-title')).toHaveText('R ' + station.id);
      await expect(right.locator('.source-title')).toHaveText('S ' + station.id);
    }
    expect(await page.evaluate(() => window.sources.filter(s => !s.closed).length)).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    const a = await left.boundingBox(), b = await right.boundingBox();
    expect(a.y).toBe(b.y);
    expect(a.x + a.width).toBeLessThanOrEqual(b.x);
    await page.evaluate(() => {
      const source = window.sources.at(-1);
      source.send({ artist: 'Noi', title: 'În oraș!' });
      source.send({ artist: 'NOI', title: 'In Oras', source: 'shazam', validForMs: 1000 });
    });
    await expect(page.locator('#comparisonResult')).toHaveText('Coincid');
    await expect(page.locator('#shazamDiagnostics')).toHaveText('Tempo — · Frecvență —');
    await page.evaluate(() => window.sources.at(-1).send({
      artist: 'NOI', title: 'In Oras', source: 'shazam', timeskew: -0.05, frequencyskew: 0,
    }));
    await expect(page.locator('#shazamDiagnostics')).toHaveText(/Tempo -5\s*% · Frecvență 0\s*%/);
    await expect(page.locator('#comparisonResult')).toHaveText('Coincid');
    const result = await page.locator('#comparisonResult').boundingBox();
    expect(result.y + result.height).toBeLessThan((await page.locator('#pauseButton').boundingBox()).y);
    await expect(left.locator('.source-status')).toHaveText(/\d+:\d+:\d+/);
    await page.evaluate(() => {
      const source = window.sources.at(-1);
      source.send({ source: 'shazam', matched: false, missId: 'one' });
      source.send({ source: 'shazam', matched: false, missId: 'two' });
    });
    await expect(right).toContainText('Fără potrivire');
    await expect(page.locator('#shazamDiagnostics')).toBeEmpty();
    await expect(left).toBeEnabled();
    await expect(page).toHaveTitle('FIP Radio France | Noi – În oraș!');
    await expect(page.locator('#comparisonResult')).toBeEmpty();
  });
});

test('accepts a tempo change and clears Pro-B only after two consecutive missed captures', async ({ page, radio }) => {
  const events = await listen(page, radio, pro);
  const first = { artist: 'Un artist', title: 'Piesă & remix' };
  const next = { artist: 'Alt artist', title: 'În direct' };
  radio.reply(pro, first);
  await expectSong(page, pro, first);
  radio.reply(pro, null);
  await expect.poll(() => events.length).toBe(2);
  await expectSong(page, pro, first);
  radio.reply(pro, next, 0.02);
  await expectSong(page, pro, next);
  radio.reply(pro, null);
  await expect.poll(() => events.length).toBe(4);
  await expectSong(page, pro, next);
  radio.reply(pro, null);
  await expectSong(page, pro);
  radio.reply(pro, first);
  await expectSong(page, pro, first);
  const miss = { source: 'shazam', matched: false, missId: expect.any(String) };
  expect(events).toEqual([first, miss, next, miss, miss, first]);
  expect(events[3].missId).not.toBe(events[4].missId);
});

test('drops a late identification after switching stations', async ({ page, radio }) => {
  const events = await listen(page, radio, pro);
  await expect.poll(() => radio.captures, { timeout: 12_000 }).toEqual([pro.id]);
  await tune(page, vanilla);
  const song = { artist: 'Vanilla artist', title: 'Vanilla track' };
  radio.reply(vanilla, song);
  await expectSong(page, vanilla, song);
  radio.reply(pro, { artist: 'Old artist', title: 'Old title' });
  const next = { ...song, title: 'Next track' };
  radio.reply(vanilla, next);
  await expectSong(page, vanilla, next);
  expect(events).toEqual([song, next]);
});
