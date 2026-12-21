import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { test as base, expect } from '@playwright/test';
import { createServer } from 'vite';

// Each scenario runs its own app and Python process. No test hooks in the deployed player.
const test = base.extend({
  interval: 2,
  buffered: false,
  radio: async ({ interval, buffered }, use) => {
    const python = existsSync('.venv/bin/python') ? '.venv/bin/python' : 'python3';
    const previousSecret = process.env.COJI_IDENTIFY_SECRET;
    process.env.COJI_IDENTIFY_SECRET = randomBytes(32).toString('hex');
    const child = spawn(python, ['-m', 'e2e.shazam_server', String(interval)], { stdio: ['pipe', 'pipe', 'inherit'] });
    const output = createInterface({ input: child.stdout });
    const captures = [], lookups = [], buffers = [];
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
        if (line === 'buffer verified') buffers.push(pro.id);
      });

      // Only Europa FM supplies metadata. Keep the actual Node -> Python HTTP
      // request, including the station, method, headers and cancellation.
      globalThis.fetch = (url, options) => {
        const target = new URL(url);
        if (target.origin === 'http://127.0.0.1:8765' && target.pathname === '/api/identify') {
          lookups.push(target.searchParams.get('station'));
          target.port = port;
          return fetch(target, options);
        }
        if (target.href === 'https://www.europafm.ro/track_info.json') {
          return Promise.resolve(Response.json({ songs: [{ artist: 'Europa', track: 'De la post' }] }));
        }
        if (buffered && target.href === pro.url) {
          // A 32 kbit/s ICY stream with one second per block. Keep it open
          // and writing so the latest twelve seconds stay fresh at lookup.
          const block = Buffer.concat([Buffer.alloc(4000, 90), Buffer.of(0)]);
          const body = new ReadableStream({
            start(controller) {
              controller.enqueue(Buffer.concat(Array(12).fill(block)));
              const timer = setInterval(() => controller.enqueue(block), 1000);
              options.signal.addEventListener('abort', () => {
                clearInterval(timer);
                controller.close();
              }, { once: true });
            },
          });
          return Promise.resolve(new Response(body, {
            headers: { 'icy-metaint': '4000', 'icy-br': '32', 'Content-Type': 'audio/mpeg' },
          }));
        }
        return Promise.resolve(new Response(null, { status: 503 }));
      };
      app = await createServer({
        logLevel: 'error', cacheDir: 'node_modules/.vite-shazam',
        server: { host: '127.0.0.1', port: 0, hmr: false },
      });
      await app.listen();
      await use({
        url: app.resolvedUrls.local[0], captures, lookups, buffers,
        reply(station, song, skew = 0) {
          const answer = song ? {
            matches: [{ timeskew: skew, frequencyskew: 0 }],
            track: { subtitle: song.artist, title: song.title },
          } : { matches: [] };
          child.stdin.write(JSON.stringify([station.id, answer]) + '\n');
        },
      });
    } finally {
      if (previousSecret === undefined) delete process.env.COJI_IDENTIFY_SECRET;
      else process.env.COJI_IDENTIFY_SECRET = previousSecret;
      child.kill();
      try { await app?.close(); } finally { globalThis.fetch = fetch; }
    }
  },
});

// Keep external audio intercepted even when a service worker would take control.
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
  await page.route(/^https:/, route => route.request().resourceType() === 'media'
    ? route.fulfill({ contentType: 'audio/mpeg', body: audio })
    : route.abort());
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

test.describe('buffered ICY recognition', () => {
  test.use({ buffered: true, interval: 18 });

  test('sends one complete audio window from Node to Python and shows the result', async ({ page, radio }) => {
    const song = { artist: 'Artist', title: 'Din flux' };
    const events = await listen(page, radio, pro);
    radio.reply(pro, song);
    await expectSong(page, pro, song);
    expect(radio.buffers).toEqual([pro.id]);
    expect(radio.captures).toEqual([pro.id]);
    expect(events).toEqual([song]);
  });
});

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

  test('shares the song after 15s while the next capture is pending, then updates both browsers', async ({ browser, page, radio }) => {
    test.setTimeout(45_000);
    const second = await browser.newPage({ serviceWorkers: 'block' });
    try {
      const song = { artist: 'Artist', title: 'Pe mobil' };
      const next = { artist: 'Alt artist', title: 'Piesa următoare' };
      await listen(page, radio, pro);
      radio.reply(pro, song);
      await expectSong(page, pro, song);
      await page.waitForTimeout(15_500);
      await expect.poll(() => radio.captures).toEqual([pro.id, pro.id]);
      const events = await listen(second, radio, pro);
      await expect(second.locator('#trackTitle')).toHaveText(song.title, { timeout: 2000 });
      await expectSong(second, pro, song);
      radio.reply(pro, next);
      await Promise.all([page, second].map(p => expectSong(p, pro, next)));
      expect(events).toEqual([song, next]);
      expect(radio.captures).toEqual([pro.id, pro.id]);
    } finally {
      await second.close();
    }
  });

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

test.describe('returning during recognition', () => {
  test.use({ interval: 15 });

  for (const whileAway of [false, true]) {
    test(`reuses Pro-B when the reply arrives ${whileAway ? 'on Vanilla' : 'after returning'}`, async ({ page, radio }) => {
      const song = { artist: 'DJ', title: 'Un singur apel' };
      await listen(page, radio, pro);
      await expect.poll(() => radio.captures, { timeout: 12_000 }).toEqual([pro.id]);
      await tune(page, vanilla);
      if (whileAway) radio.reply(pro, song);
      await page.waitForTimeout(2000);
      await expectSong(page, vanilla);
      await tune(page, pro);
      if (!whileAway) radio.reply(pro, song);
      // Do not wait out another five-second grace period.
      await expect(page.locator('#trackTitle')).toHaveText(song.title, { timeout: 2000 });
      await expectSong(page, pro, song);
      expect(radio.lookups).toEqual([pro.id]);
      expect(radio.captures).toEqual([pro.id]);
    });
  }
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
  expect(events).toEqual([first, miss, next, miss, { ...miss, cleared: true }, first]);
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
