import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';

const STREAM_URL_RE = /live\.kissfm|europafm|digifm|magicfm|virginradio|srr\.ro|profm|urbanfm|rockfm|guerrillaradio|nationalfm|dancefm|radiovibefm|radioprob|vanillaradio|radiofrance|\/accs3\/fip\/test-tone-\d+\.ts/;
const SOUND_URL_RE = /\/sounds\/(?:loading-low|error-low)\.mp3(?:\?.*)?$/;
const SOUND_CACHE_NAME = 'radio-sounds-v3';
const HLS_TEST_SEGMENT = Buffer.from(
  'R0AREABC8CUAAcEAAP8B/wAB/IAUSBIBBkZGbXBlZwlTZXJ2aWNlMDF3fEPK//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////9HQAAQAACwDQABwQAAAAHwACqxBLL//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////0dQABAAArASAAHBAADhAPAAD+EA8AC2m8DZ////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////R0EAMAdQAAB7DH4AAAABwADpgIAFIQAH2GH/8VCAA9/83gIATGF2YzYyLjI4LjEwMgBCIAjBGDj/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb/8IRAEYIwc//FHAQAxeAD//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////1CAAb/8IRAEYIwc//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHEdAABEAALANAAHBAAAAAfAAKrEEsv//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////R1AAEQACsBIAAcEAAOEA8AAP4QDwALabwNn///////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////9HQQAyB1AAALxa/gAAAAHAANiAgAUhAAndm//xUIABv/whEARgjBz/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb0cBADOJAP/////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////8IRAEYIwc//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb/8IRAEYIwcR0AREQBC8CUAAcEAAP8B/wAB/IAUSBIBBkZGbXBlZwlTZXJ2aWNlMDF3fEPK//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////9HQAASAACwDQABwQAAAAHwACqxBLL//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////0dQABIAArASAAHBAADhAPAAD+EA8AC2m8DZ////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////R0EANAdQAAD9qX4AAAABwADYgIAFIQAL4tX/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb9HAQA1iQD//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHEdAABMAALANAAHBAAAAAfAAKrEEsv//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////R1AAEwACsBIAAcEAAOEA8AAP4QDwALabwNn///////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////9HQQA2J1AAAT73fgD//////////////////////////////////////////wAAAcAAioCABSEADegN//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHP/xUIABv/whEARgjBz/8VCAAb/8IRAEYIwc//FQgAG//CEQBGCMHA==',
  'base64',
);

// Helper: intercept all radio stream URLs and serve our local test tone instead
async function mockStreams(page) {
  await page.context().route(STREAM_URL_RE, async (route) => {
    const url = route.request().url();
    if (url.endsWith('.m3u8')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        body: [
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          '#EXT-X-MEDIA-SEQUENCE:349685',
          '#EXT-X-TARGETDURATION:4',
          '#EXT-X-START:TIME-OFFSET=0',
          '#EXTINF:4.000,',
          '/accs3/fip/test-tone-349685.ts',
          '#EXTINF:4.000,',
          '/accs3/fip/test-tone-349686.ts',
          '#EXTINF:4.000,',
          '/accs3/fip/test-tone-349687.ts',
        ].join('\n'),
      });
      return;
    }

    if (url.includes('/accs3/fip/test-tone-')) {
      await route.fulfill({
        status: 200,
        contentType: 'video/mp2t',
        body: HLS_TEST_SEGMENT,
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: 'audio/mpeg',
      path: 'src/public/sounds/test-tone.mp3',
    });
  });
}

// Helper: intercept streams and respond with an error
async function mockStreamsError(page) {
  await page.context().route(STREAM_URL_RE, (route) => {
    route.abort('internetdisconnected');
  });
}

// Helper: streams answer only after a delay, so the loading state lasts long
// enough to interact with.
async function mockStreamsDelayed(page, delayMs) {
  await page.context().route(STREAM_URL_RE, async (route) => {
    await new Promise(r => setTimeout(r, delayMs));
    await route.fulfill({
      status: 200,
      contentType: 'audio/mpeg',
      path: 'src/public/sounds/test-tone.mp3',
    });
  });
}

// Helper: streams never answer — the app stays in loading.
async function mockStreamsHang(page) {
  await page.context().route(STREAM_URL_RE, () => { /* never respond */ });
}

async function getStationCount(page) {
  return page.locator('#radioSelect option').count();
}

// The tab strip is outside Playwright screenshots. Check the icon files offered to the browser.
async function expectStaticFavicons(page) {
  const paths = await page.locator('link[rel="icon"]').evaluateAll(links =>
    links.map(link => new URL(link.href).pathname)
  );
  expect(paths).toEqual(['/favicon.ico', '/images/favicon.png', '/images/favicon.svg']);
}

// --- User-facing locators ---
// Tests interact through accessible roles/names and visible text — the same
// things a user (or screen reader) perceives, never ids or CSS classes.
function ui(page) {
  return {
    playButton:     page.getByRole('button', { name: 'Redare' }),
    pauseButton:    page.getByRole('button', { name: 'Pauză' }),
    stopButton:     page.getByRole('button', { name: 'Oprește' }),
    prevButton:     page.getByRole('button', { name: 'Postul anterior' }),
    nextButton:     page.getByRole('button', { name: 'Postul următor' }),
    stationPicker:  page.getByRole('button', { name: 'Alege postul de radio' }),
    posterButton:   page.getByRole('button', { name: 'Deschide selectorul de posturi' }),
    logoButton:     page.getByRole('button', { name: 'Reîncarcă pagina' }),
    stationList:    page.getByRole('listbox', { name: 'Posturi de radio' }),
    stationOptions: page.getByRole('listbox', { name: 'Posturi de radio' }).getByRole('option'),
    loadingMsg:     page.getByText(/Se încarcă/),
    errorMsg:       page.getByText(/Eroare la încărcarea/),
  };
}

// Synchronization only (not an assertion): wait until the app finished its
// sound preload so later steps aren't racing page init.
async function waitForSoundBlobs(page) {
  await page.waitForFunction(() =>
    ['loadingNoise', 'errorNoise'].every((id) =>
      document.getElementById(id)?.dataset.blobReady === 'true'
    ),
    { timeout: 10000 },
  );
}

async function blockLateSoundRequests(page) {
  const lateSoundRequests = [];
  await page.route(SOUND_URL_RE, (route) => {
    lateSoundRequests.push(route.request().url());
    route.abort('failed');
  });
  return lateSoundRequests;
}

// A user "hears" a sound — the closest observable signal in a headless test
// is that its <audio> element is actively playing.
async function expectSoundPlaying(page, id) {
  await page.waitForFunction((audioId) => {
    const el = document.getElementById(audioId);
    return Boolean(el && !el.paused);
  }, id, { timeout: 3000 });
}

// -------------------------------------------------------------------
// Tests
// -------------------------------------------------------------------

function songEvent(route, song) {
  return route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\ndata: ' + JSON.stringify(song) + '\n\n',
  });
}

async function mockSongEvents(page) {
  await page.addInitScript(() => {
    window.sources = [];
    window.EventSource = class {
      constructor(url) {
        this.url = url;
        this.closed = false;
        window.sources.push(this);
      }
      close() { this.closed = true; }
      send(song) { this.onmessage({ data: JSON.stringify(song) }); }
    };
  });
}

async function expectMediaInfo(page, station, subtitle) {
  const info = await page.evaluate(() => {
    const { title, artist } = navigator.mediaSession.metadata;
    return [title, artist];
  });
  expect(info).toEqual([station, subtitle]);
}

// Never contact live broadcasters for metadata during playback tests.
test.beforeEach(async ({ page }) => {
  await page.route('**/api/now-playing?*', route => songEvent(route, null));
  await page.route('**/api/identify?*', () => { throw new Error('Recognition must run on the server'); });
});

test.describe('Radio Player E2E', () => {

  test.beforeEach(async ({ page }) => {
    // Block Cloudinary images to speed up tests
    await page.route(/res\.cloudinary\.com/, (route) => {
      route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.alloc(0) });
    });
  });

  // --- Page load ---

  test('page loads with correct title and idle state', async ({ page }) => {
    const c = ui(page);
    await page.goto('/');
    await expect(page).toHaveTitle('Coji Radio Player');
    await expectStaticFavicons(page);
    await expect(c.playButton).toBeVisible();
    await expect(c.pauseButton).toBeHidden();
    await expect(c.stopButton).toBeHidden();
  });

  test('play button is focused on first load so Enter starts playback', async ({ page }) => {
    const c = ui(page);
    await mockStreams(page);
    await page.goto('/');

    await expect(c.playButton).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(c.pauseButton).toBeFocused({ timeout: 8000 });
  });

  test('all radio station buttons are rendered in selector', async ({ page }) => {
    const c = ui(page);
    await page.goto('/');
    const stationCount = await getStationCount(page);
    await c.stationPicker.click();
    await expect(c.stationOptions).toHaveCount(stationCount);
  });

  // --- Play / Pause / Stop ---

  test('clicking play starts playback', async ({ page }) => {
    const c = ui(page);
    await mockStreams(page);
    await page.goto('/');

    await c.playButton.click();

    await expect(c.pauseButton).toBeVisible({ timeout: 8000 });
    await expect(c.loadingMsg).toBeHidden();
    await expect(page).toHaveTitle('Kiss FM');
    await expectStaticFavicons(page);
  });

  test('shows the current song above the controls only while playing', async ({ page }) => {
    const c = ui(page);
    await page.setViewportSize({ width: 320, height: 640 });
    await mockStreams(page);
    const requests = [];
    const title = 'O piesă cu un titlu foarte lung - '.repeat(4) + 'Remix';
    await page.route('**/api/now-playing?*', route => {
      const id = new URL(route.request().url()).searchParams.get('station');
      requests.push(id);
      return songEvent(route, id === 'kiss-fm' ? { title, artist: 'A & B' } : null);
    });
    await page.goto('/');
    await page.locator('#player').evaluate(audio => { audio.loop = true; });
    const status = page.getByRole('status');
    await expect(status).toHaveText('', { useInnerText: true });
    expect(requests).toEqual([]);
    const y = (await c.playButton.boundingBox()).y;
    await c.playButton.click();
    await expect(status.getByText(title)).toBeVisible();
    const line = page.locator('#trackTitle');
    await expect(line).toHaveAttribute('data-clipped', '');
    const box = await line.boundingBox();
    expect(Math.abs(box.x + box.width / 2 - 160)).toBeLessThan(1);
    const icon = status.getByRole('img', { name: 'Titlu transmis de post' });
    await expect(icon).toBeVisible();
    const source = await icon.boundingBox();
    expect(source.x + source.width / 2).toBeCloseTo(160, 1);
    expect(source.y + source.height).toBeLessThan((await status.getByText('A & B').boundingBox()).y);
    await expect(status.getByText('A & B')).toBeVisible();
    expect((await c.pauseButton.boundingBox()).y).toBe(y);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await expect(page).toHaveTitle(`Kiss FM | A & B – ${title}`);
    await expectMediaInfo(page, 'Kiss FM', `${title} – A & B`);
    await c.pauseButton.click();
    await expect(status).toHaveText('', { useInnerText: true });
    await expect(page).toHaveTitle('Kiss FM');
    await expectMediaInfo(page, 'Kiss FM', 'Coji Radio Player');
    await c.playButton.click();
    await expect(status.getByText(title)).toBeVisible();
    await expect(page).toHaveTitle(`Kiss FM | A & B – ${title}`);
    await c.nextButton.click();
    await expect(status).toHaveText('', { useInnerText: true });
    await expect(page).toHaveTitle('Europa FM');
    await expectMediaInfo(page, 'Europa FM', 'Coji Radio Player');
    await expect.poll(() => requests).toEqual(['kiss-fm', 'kiss-fm', 'europa-fm']);
    await expect(c.pauseButton).toBeVisible();
  });

  test('opens an on-demand song search and keeps the selected track across live updates', async ({ page, context }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await mockStreams(page);
    await page.addInitScript(() => {
      window.EventSource = class {
        constructor() { window.sendSong = song => this.onmessage({ data: JSON.stringify(song) }); }
        close() {}
      };
    });
    const song = { artist: 'A & B', title: 'În oraș #2 / 100%?' };
    const requests = [];
    const image = 'https://api.kissfm.ro/cover.png';
    await page.route('https://api.kissfm.ro/**', route => {
      requests.push(route.request().url());
      if (route.request().url() === image) return route.fulfill({ path: 'src/public/images/logo.png' });
      return route.fulfill({ json: { data: [{ stream_id: 1, track: { ...song, is_song: true, cover: { url: image } } }] } });
    });
    await context.route('https://www.youtube.com/**', route => route.fulfill({ body: 'Search' }));
    await page.goto('/');
    await page.locator('#player').evaluate(audio => { audio.loop = true; });
    await ui(page).playButton.click();
    await page.waitForFunction(() => window.sendSong !== undefined);
    await page.evaluate(song => window.sendSong(song), song);
    const button = page.getByRole('button', { name: /Salvează pe/ });
    const dialog = page.getByRole('dialog', { name: 'Caută piesa' });
    const c = ui(page);
    await c.stationPicker.click();
    const bounds = await c.stationList.boundingBox();
    await page.keyboard.press('Escape');
    expect(requests).toEqual([]);
    await button.hover();
    await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await button.press('Enter');
    await expect(page.locator('#nowPlayingTrack')).toHaveAttribute('aria-expanded', 'true');
    await expect(dialog.getByRole('button')).toHaveCount(0);
    expect(await dialog.boundingBox()).toEqual(bounds);
    await expect(dialog.getByRole('link', { name: 'Spotify' })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(dialog.getByRole('link', { name: 'YouTube' })).toBeFocused();
    await page.keyboard.press('End');
    await expect(dialog.getByRole('link', { name: 'Apple Music' })).toBeFocused();
    await expect(dialog.locator('#searchCover img')).toBeVisible();
    await expect(dialog.locator('#itunesStore')).toBeHidden();
    expect(requests).toEqual(['https://api.kissfm.ro/api/v2/now-playing', image]);
    await page.keyboard.press('Escape');
    await expect(button).toBeFocused();
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    const artist = await button.locator('#trackArtist').boundingBox();
    const title = await button.locator('#trackTitle').boundingBox();
    expect(title.y - artist.y - artist.height).toBeCloseTo(1);
    const prompt = button.locator('#trackSearch');
    await expect(button).toHaveAccessibleName(
      `Titlu transmis de post ${song.artist} ${song.title} Salvează pe Spotify, YouTube sau Apple Music`);
    await expect(prompt.locator('svg')).toHaveCount(3);
    const poster = await c.posterButton.boundingBox();
    const row = await prompt.boundingBox();
    expect(row.y - title.y - title.height).toBeCloseTo(3);
    expect(row.y + row.height).toBeLessThan((await c.pauseButton.boundingBox()).y);
    for (const box of [artist, title, row]) {
      expect(box.x + box.width / 2).toBeCloseTo(poster.x + poster.width / 2, 1);
    }
    await prompt.locator('svg').last().click();
    await page.evaluate(() => window.sendSong({ title: 'Următoarea', artist: 'C' }));
    await expect(dialog.getByText(song.title)).toBeVisible();
    await expect(page).toHaveTitle('Kiss FM | C – Următoarea');
    const term = encodeURIComponent(song.artist + ' ' + song.title);
    const link = name => dialog.getByRole('link', { name });
    await expect(link('Spotify')).toHaveAttribute('href', 'https://open.spotify.com/search/' + term);
    await expect(link('Apple Music')).toHaveAttribute('href', 'https://music.apple.com/search?term=' + term);
    expect(requests.filter(url => url !== image)).toHaveLength(1);
    const popup = page.waitForEvent('popup');
    await link('YouTube').click();
    const results = await popup;
    await expect(results).toHaveURL('https://www.youtube.com/results?search_query=' + term);
    await results.close();
    await expect(dialog).toBeHidden();
    await expect(button).toContainText('Următoarea');
    await expect(ui(page).pauseButton).toBeVisible();
  });

  test('loads matching iTunes artwork and the store link only when the song is opened', async ({ page }) => {
    await mockStreams(page);
    const song = { artist: 'Artist', title: 'Titlu' };
    let apiRequests = 0;
    await page.route('**/api/**', route => { apiRequests++; return songEvent(route, song); });
    const lookups = [];
    const artworkUrl100 = 'https://is1-ssl.mzstatic.com/image/cover.jpg';
    await page.route('https://itunes.apple.com/search?*', route => {
      lookups.push(Object.fromEntries(new URL(route.request().url()).searchParams));
      const item = {
        kind: 'song', artistName: song.artist, trackName: song.title, trackPrice: 3.99,
        collectionId: 123, trackId: 456, artworkUrl100,
      };
      return route.fulfill({ json: { results: [
        { ...item, artistName: 'Alt artist', trackId: 1 },
        { ...item, trackName: 'Titlu (Live)', trackId: 2 },
        { ...item, artworkUrl100: 'https://example.com/image.jpg', trackId: 3 },
        item,
      ] } });
    });
    await page.route(artworkUrl100, route => route.fulfill({ path: 'src/public/images/logo.png' }));
    await page.goto('/');
    await ui(page).nextButton.click();
    const trigger = page.getByRole('button', { name: /Salvează pe/ });
    await expect(trigger).toBeVisible();
    expect(lookups).toEqual([]);
    await trigger.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('#searchCover img')).toBeVisible();
    expect(lookups).toEqual([expect.objectContaining({ term: 'Artist Titlu', country: 'ro', entity: 'song' })]);
    await expect(dialog.getByRole('link')).toHaveCount(4);
    await expect(dialog.getByRole('link', { name: /iTunes Store/ })).toHaveAttribute('href',
      'https://itunes.apple.com/ro/album/id123?i=456&app=itunes');
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 710 });
      const cover = await dialog.locator('#searchCover img').boundingBox();
      const badge = await dialog.locator('#itunesStore img').boundingBox();
      expect(badge.y + badge.height).toBeCloseTo(cover.y + cover.height);
    }
    await page.locator('body').click({ position: { x: 10, y: 10 } });
    await expect(dialog).toBeHidden();
    await trigger.click();
    await expect(dialog.locator('#itunesStore')).toBeVisible();
    expect(lookups).toHaveLength(1);
    expect(apiRequests).toBe(1);
    await page.keyboard.press('Escape');
    song.title = 'Piesă nouă';
    await ui(page).nextButton.click();
    await expect(trigger).toContainText(song.title);
    await trigger.click();
    await expect(dialog.locator('#itunesStore')).toBeHidden();
    await expect(dialog.locator('#searchCover img')).toBeHidden();
    await expect(dialog.getByRole('link')).toHaveCount(3);
    expect(lookups).toHaveLength(1);
  });

  test('centers a long song and its iTunes artwork as the open menu resizes', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 710 });
    await mockStreams(page);
    const song = { artist: 'Coldplay', title: 'Every Teardrop Is a Waterfall' };
    const artworkUrl100 = 'https://is1-ssl.mzstatic.com/image/cover.jpg';
    await page.route('**/api/now-playing?*', route => songEvent(route, song));
    await page.route(artworkUrl100, route => route.fulfill({ path: 'src/public/images/logo.png' }));
    let lookups = 0;
    await page.route('https://itunes.apple.com/search?*', route => {
      lookups++;
      return route.fulfill({ json: { results: [{
        kind: 'song', artistName: song.artist, trackName: song.title, trackPrice: 3.99,
        collectionId: 123, trackId: 456, artworkUrl100,
      }] } });
    });
    await page.goto('/');
    await ui(page).nextButton.click();
    await page.getByRole('button', { name: /Salvează pe/ }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('#searchCover img')).toBeVisible();
    const spotify = dialog.getByRole('link', { name: 'Spotify' });
    const top = (await spotify.boundingBox()).y;
    for (const width of [390, 320, 1024]) {
      await page.setViewportSize({ width, height: 710 });
      await expect(async () => {
        const cover = await dialog.locator('#searchCover img').boundingBox();
        const badge = await dialog.locator('#itunesStore img').boundingBox();
        const title = await dialog.getByText(song.title).evaluate(element => {
          const text = document.createRange();
          text.selectNodeContents(element);
          return text.getBoundingClientRect().toJSON();
        });
        const stacked = title.bottom < cover.y;
        if (width === 320) expect(stacked).toBe(true);
        if (width === 1024) expect(stacked).toBe(false);
        if (stacked) expect(title.x + title.width / 2).toBeCloseTo(width / 2, 0);
        else expect(Math.abs(title.top - cover.y)).toBeLessThan(4);
        const right = stacked ? badge.x + badge.width : Math.max(badge.x + badge.width, title.right);
        expect((cover.x + right) / 2).toBeCloseTo(width / 2, 0);
        expect(badge.y + badge.height).toBeCloseTo(cover.y + cover.height);
        expect((await spotify.boundingBox()).y).toBe(top);
      }).toPass({ timeout: 2000 });
    }
    expect(lookups).toBe(1);
  });

  test('keeps all three searches usable when iTunes is unavailable', async ({ page }) => {
    await mockStreams(page);
    await page.route('**/api/now-playing?*', route => songEvent(route, { artist: 'A', title: 'B' }));
    await page.route('https://itunes.apple.com/search?*', route => route.fulfill({ status: 503 }));
    await page.goto('/');
    await ui(page).nextButton.click();
    const response = page.waitForResponse('https://itunes.apple.com/search?*');
    await page.getByRole('button', { name: /Salvează pe/ }).click();
    await response;
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('link')).toHaveCount(3);
    await expect(dialog.locator('#searchCover img')).toBeHidden();
    await expect(dialog.locator('#itunesStore')).toBeHidden();
    await page.keyboard.press('End');
    await page.keyboard.press('Tab');
    await expect(dialog).toBeHidden();
  });

  test('receives Shazam over one SSE connection for every station without usable metadata', async ({ page }) => {
    test.setTimeout(60_000);
    await mockStreams(page);
    const stations = JSON.parse(readFileSync('src/stations.json', 'utf8'));
    const subscriptions = [];
    await page.route('**/api/now-playing?*', route => {
      const request = route.request();
      expect(request.method()).toBe('GET');
      expect(request.headers().accept).toBe('text/event-stream');
      subscriptions.push(new URL(request.url()).searchParams.get('station'));
      return songEvent(route, { title: 'Piesa', artist: 'Artist', source: 'shazam', validForMs: 8000 });
    });
    await page.goto('/');
    await page.locator('#player').evaluate(audio => { audio.loop = true; });
    const c = ui(page);
    for (const [index, station] of stations.entries()) {
      await (index ? c.nextButton : c.playButton).click();
      await expect(page).toHaveTitle(station.name + ' | Artist – Piesa');
      await expect(page.getByRole('img', { name: 'Piesă identificată cu Shazam' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Ce piesă e?' })).toHaveCount(0);
    }
    expect(subscriptions).toEqual(stations.map(station => station.id));
  });

  async function startProB(page) {
    await page.clock.install();
    await mockStreams(page);
    await mockSongEvents(page);
    await page.goto('/');
    await page.locator('#player').evaluate(audio => { audio.loop = true; });
    const c = ui(page);
    await c.stationPicker.click();
    await page.getByRole('option', { name: 'Radio Pro-B România' }).click();
    await expect(c.pauseButton).toBeVisible();
    await page.waitForFunction(() => window.sources.length === 1);
    return c;
  }

  const send = (page, song) => page.evaluate(data => window.sources[0].send(data), song);
  const match = { title: 'Piesa mea', artist: 'Artist', source: 'shazam', validForMs: 8000 };
  const miss = missId => ({ source: 'shazam', matched: false, missId });

  async function visitRadioRomania(page, c, awayMs = 2000) {
    await c.prevButton.click();
    await page.waitForFunction(() => window.sources.length === 2);
    await expect(page).toHaveTitle('Radio România Muzical');
    await page.evaluate(() => window.sources[1].send({ artist: 'Orchestra', title: 'Concert' }));
    await expect(page).toHaveTitle('Radio România Muzical | Orchestra – Concert');
    await page.clock.fastForward(awayMs);
    await c.nextButton.click();
    await page.waitForFunction(() => window.sources.length === 3);
    // Nothing has arrived on the new Pro-B subscription yet.
  }

  test('restores Pro-B on a two-second switch even when the lookup cache has expired', async ({ page }) => {
    const c = await startProB(page);
    await send(page, { ...match, validForMs: 1000 });
    await page.clock.fastForward(4000);
    await expect(page).toHaveTitle('Radio Pro-B România | Artist – Piesa mea');
    await visitRadioRomania(page, c);
    await expect(page).toHaveTitle('Radio Pro-B România | Artist – Piesa mea', { timeout: 1000 });
    await expect(page.getByRole('img', { name: 'Piesă identificată cu Shazam' })).toBeVisible();
    await expectMediaInfo(page, 'Radio Pro-B România', 'Piesa mea – Artist');
    await page.evaluate(() => window.sources[2].send(null));
    await expect(page.locator('#trackTitle')).toHaveText(match.title);
    await page.evaluate(() => window.sources[2].send({ artist: 'Alt artist', title: 'Piesa nouă' }));
    await expect(page).toHaveTitle('Radio Pro-B România | Alt artist – Piesa nouă');
  });

  test('a quick return preserves the first missed capture and ignores its replay', async ({ page }) => {
    const c = await startProB(page);
    await send(page, match);
    await page.clock.fastForward(15_000);
    await send(page, miss('first'));
    await visitRadioRomania(page, c);
    const publish = data => page.evaluate(event => window.sources[2].send(event), data);
    await publish(miss('first'));
    await expect(page.locator('#trackTitle')).toHaveText(match.title);
    await publish(miss('second'));
    await expect(page).toHaveTitle('Radio Pro-B România');
  });

  test('a quick return does not restart the 90-second display timeout', async ({ page }) => {
    const c = await startProB(page);
    await send(page, match);
    await page.clock.fastForward(80_000);
    await visitRadioRomania(page, c);
    await expect(page.locator('#trackTitle')).toHaveText(match.title);
    await page.clock.fastForward(9000);
    await expect(page).toHaveTitle('Radio Pro-B România');
  });

  test('a cached confirmation replayed on return does not restart the display timeout', async ({ page }) => {
    const c = await startProB(page);
    const first = { ...match, captureId: 'original' };
    await send(page, first);
    await page.clock.fastForward(4000);
    await visitRadioRomania(page, c);
    await page.evaluate(song => window.sources[2].send(song), { ...first, validForMs: 2000 });
    await page.clock.fastForward(85_000);
    await expect(page).toHaveTitle('Radio Pro-B România');
  });

  test('a late listener gets only the remaining display time, even across a reload', async ({ page }) => {
    const c = await startProB(page);
    await send(page, { ...match, captureId: 'original', displayForMs: 6500 });
    await page.clock.fastForward(2500);
    await page.reload();
    await c.playButton.click();
    await expect(page.locator('#trackTitle')).toHaveText(match.title);
    await send(page, { ...match, captureId: 'original', displayForMs: 90_000 });
    await page.clock.fastForward(4500);
    await expect(page.locator('#nowPlayingTrack')).toBeHidden();
    await expect(page).toHaveTitle('Radio Pro-B România');
  });

  test('carries a first missed capture to a late listener and accepts a shared clear on reconnect', async ({ page }) => {
    await startProB(page);
    await send(page, { ...match, captureId: 'original', displayForMs: 48_000, firstMissId: 'first', validForMs: 0 });
    await expect(page.locator('#trackTitle')).toHaveText(match.title);
    await send(page, miss('second'));
    await expect(page.locator('#nowPlayingTrack')).toBeHidden();
    await send(page, { ...match, captureId: 'new', displayForMs: 89_000 });
    await send(page, { ...miss('fourth'), cleared: true });
    await expect(page.locator('#nowPlayingTrack')).toBeHidden();
    await expect(page).toHaveTitle('Radio Pro-B România');
  });

  test('does not restore Pro-B after spending more than 15 seconds away', async ({ page }) => {
    const c = await startProB(page);
    await send(page, match);
    await visitRadioRomania(page, c, 16_000);
    await expect(page).toHaveTitle('Radio Pro-B România');
    await expect(page.locator('#trackTitle')).toBeEmpty();
  });

  test('does not restore a recognition that expired during a quick switch', async ({ page }) => {
    const c = await startProB(page);
    await send(page, match);
    await page.clock.fastForward(89_000);
    await visitRadioRomania(page, c);
    await expect(page).toHaveTitle('Radio Pro-B România');
    await expect(page.locator('#trackTitle')).toBeEmpty();
  });

  test('ignores both old subscriptions after switching from Pro-B to Vanilla and back', async ({ page }) => {
    const c = await startProB(page);
    await c.nextButton.click();
    await page.waitForFunction(() => window.sources.length === 2);
    await c.prevButton.click();
    await page.waitForFunction(() => window.sources.length === 3);
    expect(await page.evaluate(() => window.sources.map(s => [s.url, s.closed]))).toEqual([
      ['/api/now-playing?station=radio-pro-b-romania', true],
      ['/api/now-playing?station=vanilla-radio-deep', true],
      ['/api/now-playing?station=radio-pro-b-romania', false],
    ]);
    await page.evaluate(song => {
      const [old, vanilla, current] = window.sources;
      current.send(song);
      vanilla.send({ ...song, title: 'Vanilla' });
      old.send({ ...song, title: 'Old' });
      old.send({ source: 'shazam', matched: false, missId: 'old-1' });
      old.send({ source: 'shazam', matched: false, missId: 'old-2' });
    }, match);
    await expect(page).toHaveTitle('Radio Pro-B România | Artist – Piesa mea');
    await expect(page.locator('#trackTitle')).toHaveText(match.title);
    await expectMediaInfo(page, 'Radio Pro-B România', 'Piesa mea – Artist');
    expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('recognition:radio-pro-b-romania')).title))
      .toBe(match.title);
  });

  test('updates Pro-B in place on the same connection and ignores messages after pause', async ({ page }) => {
    await page.route('https://itunes.apple.com/**', route => route.fulfill({ json: { results: [] } }));
    const c = await startProB(page);
    const y = (await c.pauseButton.boundingBox()).y;
    await send(page, null);
    await send(page, match);
    await expect(page).toHaveTitle('Radio Pro-B România | Artist – Piesa mea');
    await expectMediaInfo(page, 'Radio Pro-B România', 'Piesa mea – Artist');
    const icon = await page.getByRole('img', { name: 'Piesă identificată cu Shazam' }).boundingBox();
    const artist = await page.locator('#trackArtist').boundingBox();
    expect(icon.x + icon.width / 2).toBeCloseTo(artist.x + artist.width / 2, 1);
    expect(icon.y + icon.height).toBeLessThan(artist.y);
    await page.getByRole('button', { name: /Salvează pe/ }).click();
    await expect(page.getByRole('link', { name: 'Spotify' })).toHaveAttribute('href',
      'https://open.spotify.com/search/Artist%20Piesa%20mea');
    await page.keyboard.press('Escape');
    await page.clock.fastForward(15_000);
    await send(page, { ...match, title: 'Piesa nouă' });
    await expect(page).toHaveTitle('Radio Pro-B România | Artist – Piesa nouă');
    await expectMediaInfo(page, 'Radio Pro-B România', 'Piesa nouă – Artist');
    expect((await c.pauseButton.boundingBox()).y).toBe(y);
    await c.pauseButton.click();
    await expect(c.playButton).toBeVisible();
    expect(await page.evaluate(() => window.sources.map(source => source.closed))).toEqual([true]);
    await send(page, match);
    await expect(page).toHaveTitle('Radio Pro-B România');
    await expectMediaInfo(page, 'Radio Pro-B România', 'Coji Radio Player');
  });

  test('keeps a match for up to 90 seconds after its last confirmation, then accepts new songs', async ({ page }) => {
    const c = await startProB(page);
    await send(page, match);
    await page.clock.fastForward(70_000);
    await send(page, null);
    await expect(page).toHaveTitle('Radio Pro-B România | Artist – Piesa mea');
    await send(page, match);
    await page.clock.fastForward(30_000);
    await send(page, miss('incomplete-mix'));
    await send(page, null);
    await expectMediaInfo(page, 'Radio Pro-B România', 'Piesa mea – Artist');
    await page.clock.fastForward(61_000);
    await expect(page).toHaveTitle('Radio Pro-B România');
    await expectMediaInfo(page, 'Radio Pro-B România', 'Coji Radio Player');
    await expect(c.pauseButton).toBeVisible();
    await send(page, { ...match, title: 'A doua' });
    await expect(page).toHaveTitle('Radio Pro-B România | Artist – A doua');
    expect(await page.evaluate(() => window.sources.length)).toBe(1);
  });

  test('counts two distinct missed captures even with empty metadata or a cached replay', async ({ page }) => {
    const c = await startProB(page);
    await send(page, match);
    await send(page, miss('first'));
    await send(page, null);
    await send(page, miss('first'));
    await expect(page).toHaveTitle('Radio Pro-B România | Artist – Piesa mea');
    await expectMediaInfo(page, 'Radio Pro-B România', 'Piesa mea – Artist');
    await send(page, miss('second'));
    await expect(page.getByRole('status')).toHaveText('', { useInnerText: true });
    await expect(page).toHaveTitle('Radio Pro-B România');
    await expectMediaInfo(page, 'Radio Pro-B România', 'Coji Radio Player');
    expect(await page.evaluate(() => sessionStorage.getItem('recognition:radio-pro-b-romania'))).toBeNull();
    await expect(c.pauseButton).toBeVisible();
    await send(page, { ...match, title: 'Următoarea' });
    await expect(page).toHaveTitle('Radio Pro-B România | Artist – Următoarea');
    expect(await page.evaluate(() => window.sources.length)).toBe(1);
  });

  test('a reconfirmation resets the miss count on Vanilla too', async ({ page }) => {
    const c = await startProB(page);
    await c.nextButton.click();
    await page.waitForFunction(() => window.sources.length === 2);
    const publish = data => page.evaluate(event => window.sources[1].send(event), data);
    await publish(match);
    await publish(miss('first'));
    await publish(match);
    await publish(miss('second'));
    await expect(page).toHaveTitle('Vanilla Radio Deep | Artist – Piesa mea');
    await publish(miss('third'));
    await expect(page).toHaveTitle('Vanilla Radio Deep');
    await expectMediaInfo(page, 'Vanilla Radio Deep', 'Coji Radio Player');
  });

  test('prefers radio metadata even for the same song and clears Shazam expiry', async ({ page }) => {
    await startProB(page);
    await send(page, match);
    await send(page, miss('first'));
    await expect(page.getByRole('img', { name: 'Piesă identificată cu Shazam' })).toBeVisible();
    await send(page, { title: match.title, artist: match.artist });
    await send(page, miss('second'));
    await send(page, miss('third'));
    await expect(page.getByRole('img', { name: 'Titlu transmis de post' })).toBeVisible();
    await page.clock.fastForward(91_000);
    await expect(page).toHaveTitle('Radio Pro-B România | Artist – Piesa mea');
    await send(page, null);
    await expect(page).toHaveTitle('Radio Pro-B România');
  });

  test('restores a fresh match immediately on reload and respects the SSE cache deadline', async ({ page }) => {
    const c = await startProB(page);
    await send(page, match);
    await page.clock.fastForward(5000);
    await page.reload();
    await expect(page).toHaveTitle('Radio Pro-B România');
    await c.playButton.click();
    await expect(c.pauseButton).toBeVisible();
    await expect(page).toHaveTitle('Radio Pro-B România | Artist – Piesa mea', { timeout: 1000 });
    await send(page, null);
    await expect(page.getByRole('img', { name: 'Piesă identificată cu Shazam' })).toBeVisible();
    await expectMediaInfo(page, 'Radio Pro-B România', 'Piesa mea – Artist');
    await send(page, { ...match, title: 'A doua' });
    await expect(page).toHaveTitle('Radio Pro-B România | Artist – A doua');
    await c.pauseButton.click();
    await page.clock.fastForward(8500);
    await page.reload();
    await c.playButton.click();
    await expect(c.pauseButton).toBeVisible();
    await expect(page).toHaveTitle('Radio Pro-B România');
    await expect(page.getByRole('status')).toHaveText('', { useInnerText: true });
  });

  test('stops recognition events when offline', async ({ page, context }) => {
    await startProB(page);
    await send(page, match);
    await context.setOffline(true);
    await page.waitForFunction(() => window.sources[0].closed);
    await send(page, match);
    await expect(page.getByRole('status')).toHaveText('', { useInnerText: true });
    await page.clock.fastForward(60_000);
    expect(await page.evaluate(() => window.sources.length)).toBe(1);
  });

  test('reads ICY music and audio from one request without an API connection', async ({ page }) => {
    const c = ui(page);
    const audio = readFileSync('src/public/sounds/test-tone.mp3');
    const song = Buffer.from("StreamTitle='KissFM - Artist - Direct';");
    const size = Math.ceil(song.length / 16);
    const payload = Buffer.concat([
      audio.subarray(0, 16384), Buffer.from([size]), song, Buffer.alloc(size * 16 - song.length),
      audio.subarray(16384),
    ]);
    let connections = 0;
    let lookups = 0;
    await page.route('**/api/now-playing?*', route => {
      lookups++;
      return songEvent(route, null);
    });
    await page.context().route(STREAM_URL_RE, route => {
      const headers = {
        'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Icy-MetaData',
        'Access-Control-Expose-Headers': 'icy-metaint', 'icy-metaint': '16384',
      };
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      connections++;
      expect(route.request().headers()['icy-metadata']).toBe('1');
      return route.fulfill({ contentType: 'audio/mpeg', headers, body: payload });
    });
    await page.goto('/');
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await c.playButton.click();
    await expect(page.getByRole('status')).toContainText('Direct');
    await expect(page.getByRole('status')).toContainText('Artist');
    await expect(page).toHaveTitle('Kiss FM | Artist – Direct');
    await expectMediaInfo(page, 'Kiss FM', 'Direct – Artist');
    await page.waitForFunction(() => document.getElementById('player').currentTime > 0.8);
    expect(connections).toBe(1);
    expect(lookups).toBe(0);
    await c.pauseButton.click();
    await expect(page.getByRole('status')).toHaveText('', { useInnerText: true });
  });

  test('uses SSE for station branding and closes it when a direct ICY title returns', async ({ page }) => {
    await mockStreams(page);
    await mockSongEvents(page);
    await page.goto('/');
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await page.evaluate(() => {
      document.getElementById('player').loop = true;
      navigator.serviceWorker.controller.postMessage = (message, ports) => {
        if (message.type === 'listen-icy') window.icy = ports[0];
      };
    });
    await ui(page).playButton.click();
    await page.waitForFunction(() => window.icy);
    await page.evaluate(() => window.icy.postMessage('KissFM Live! - #1 Hit Radio'));
    await page.waitForFunction(() => window.sources.length === 1);
    await send(page, match);
    await expect(page).toHaveTitle('Kiss FM | Artist – Piesa mea');
    await page.evaluate(() => window.icy.postMessage('KissFM - Artist - Direct'));
    await expect(page).toHaveTitle('Kiss FM | Artist – Direct');
    await expect(page.getByRole('img', { name: 'Titlu transmis de post' })).toBeVisible();
    expect(await page.evaluate(() => window.sources.map(source => source.closed))).toEqual([true]);
    await send(page, match);
    await expect(page).toHaveTitle('Kiss FM | Artist – Direct');
    await page.evaluate(() => window.icy.postMessage('KissFM Live! - #1 Hit Radio'));
    await page.waitForFunction(() => window.sources.length === 2);
    await page.evaluate(() => window.sources[1].send({ title: 'Altă piesă', artist: 'Artist' }));
    await expect(page).toHaveTitle('Kiss FM | Artist – Altă piesă');
  });

  test('updates the background tab title on the same SSE connection until playback pauses', async ({ page }) => {
    const c = ui(page);
    await page.clock.install();
    await mockStreams(page);
    await mockSongEvents(page);
    await page.goto('/');
    await page.locator('#player').evaluate(audio => { audio.loop = true; });
    await c.nextButton.click();
    await page.waitForFunction(() => window.sources.length === 1);
    const status = page.getByRole('status');
    await page.evaluate(() => window.sources[0].send({ title: 'Piesa 1', artist: 'Artist' }));
    await expect(status).toContainText('Piesa 1');
    await expect(page).toHaveTitle('Europa FM | Artist – Piesa 1');
    await page.clock.fastForward(40_001);
    expect(await page.evaluate(() => window.sources.length)).toBe(1);
    await page.evaluate(() => window.sources[0].send({ title: 'Piesa 2', artist: 'Altul' }));
    await expect(status).toContainText('Piesa 2');
    await expect(page).toHaveTitle('Europa FM | Altul – Piesa 2');
    await expectMediaInfo(page, 'Europa FM', 'Piesa 2 – Altul');
    const setHidden = hidden => page.evaluate(value => {
      Object.defineProperty(document, 'hidden', { value, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    await setHidden(true);
    expect(await page.evaluate(() => window.sources[0].closed)).toBe(false);
    await page.evaluate(() => window.sources[0].send({ title: 'Piesa 3', artist: 'Artist' }));
    await expect(page).toHaveTitle('Europa FM | Artist – Piesa 3');
    await expectMediaInfo(page, 'Europa FM', 'Piesa 3 – Artist');
    await setHidden(false);
    expect(await page.evaluate(() => window.sources.length)).toBe(1);
    await expect(status).toContainText('Piesa 3');
    await expect(page).toHaveTitle('Europa FM | Artist – Piesa 3');
    await page.evaluate(() => window.sources[0].send(null));
    await expect(status).toHaveText('', { useInnerText: true });
    await expect(page).toHaveTitle('Europa FM');
    await expectMediaInfo(page, 'Europa FM', 'Coji Radio Player');
    await setHidden(true);
    await c.pauseButton.click();
    await expect(c.playButton).toBeVisible();
    expect(await page.evaluate(() => window.sources[0].closed)).toBe(true);
    await c.playButton.click();
    await page.waitForFunction(() => window.sources.length === 2);
    await page.evaluate(() => {
      window.sources[1].send({ title: 'Piesa 4', artist: 'Artist' });
      window.sources[0].send({ title: 'Expirată', artist: 'Artist' });
    });
    await expect(page).toHaveTitle('Europa FM | Artist – Piesa 4');
    await expectMediaInfo(page, 'Europa FM', 'Piesa 4 – Artist');
  });

  test('switches subscriptions and keeps playing on a metadata error', async ({ page }) => {
    const c = ui(page);
    await mockStreams(page);
    await page.route('**/api/now-playing?station=europa-fm', route => {
      expect(route.request().headers().accept).toBe('text/event-stream');
      return songEvent(route, { title: 'Piesă live', artist: 'Artist' });
    });
    await page.route('**/api/now-playing?station=digi-fm', route => route.fulfill({ status: 503 }));
    await page.goto('/');
    await page.locator('#player').evaluate(audio => { audio.loop = true; });
    await c.nextButton.click();
    const status = page.getByRole('status');
    await expect(status).toContainText('Piesă live');
    const failed = page.waitForResponse('**/api/now-playing?station=digi-fm');
    await c.nextButton.click();
    await failed;
    await expect(status).toHaveText('', { useInnerText: true });
    await expect(c.pauseButton).toBeVisible();
    await expect(c.errorMsg).toBeHidden();
  });

  test('rejects unknown station IDs and non-GET requests to the metadata endpoint', async ({ request }) => {
    expect((await request.get('/api/now-playing?station=https://example.com/')).status()).toBe(400);
    expect((await request.post('/api/now-playing?station=kiss-fm')).status()).toBe(405);
  });

  test('clicking stop returns to idle', async ({ page }) => {
    const c = ui(page);
    // Delay stream response so loading state lasts long enough to click stop
    await mockStreamsDelayed(page, 2000);
    await page.goto('/');

    await c.playButton.click();
    await expect(c.stopButton).toBeVisible({ timeout: 3000 });
    await expect(page).toHaveTitle('Se încarcă... Kiss FM');
    await expectStaticFavicons(page);

    await c.stopButton.click();
    await expect(page).toHaveTitle('Coji Radio Player');
    await expectStaticFavicons(page);
    await expect(c.playButton).toBeVisible();
    await expect(c.stopButton).toBeHidden();
  });

  test('keyboard focus stays in the center playback controls', async ({ page }) => {
    const c = ui(page);
    await mockStreams(page);
    await page.goto('/');

    await c.playButton.focus();
    await page.keyboard.press('Enter');
    await expect(c.pauseButton).toBeFocused({ timeout: 8000 });

    await page.keyboard.press('Enter');
    await expect(c.playButton).toBeFocused();
  });

  test('keyboard focus returns to play after stopping from the center control', async ({ page }) => {
    const c = ui(page);
    await mockStreamsDelayed(page, 2000);
    await page.goto('/');

    await c.playButton.focus();
    await page.keyboard.press('Enter');
    await expect(c.stopButton).toBeFocused({ timeout: 3000 });

    await page.keyboard.press('Enter');
    await expect(c.playButton).toBeFocused();
  });

  // --- Station switching ---

  test('clicking next changes station', async ({ page }) => {
    const c = ui(page);
    await mockStreams(page);
    await page.goto('/');

    await c.playButton.click();
    await expect(c.pauseButton).toBeVisible({ timeout: 8000 });
    await expect(page).toHaveTitle(/Kiss FM/);

    await c.nextButton.click();

    // The next station's name shows up in the title (while loading and playing)
    await expect(page).toHaveTitle(/Europa FM/, { timeout: 8000 });
  });

  test('clicking prev wraps to last station from first', async ({ page }) => {
    const c = ui(page);
    await mockStreams(page);
    await page.goto('/');

    await c.playButton.click();
    await expect(c.pauseButton).toBeVisible({ timeout: 8000 });

    // Prev from the first station should wrap to the last one (FIP Radio France)
    await c.prevButton.click();
    await expect(page).toHaveTitle(/FIP/, { timeout: 8000 });
  });

  test('a transient stall on the HLS station does not interrupt playback', async ({ page }) => {
    const c = ui(page);
    await mockStreams(page);
    await page.goto('/');

    // Play the HLS station (FIP) the way a user would: pick it from the selector
    await c.stationPicker.click();
    await page.getByRole('option', { name: 'FIP Radio France' }).click();
    await expect(c.pauseButton).toBeVisible({ timeout: 8000 });

    // Browsers routinely emit 'stalled' between HLS segment fetches even when
    // playback is fine. Simulate that browser-level event and make sure the
    // player does NOT flash into loading/error while audio keeps playing.
    await page.locator('#player').evaluate((player) => {
      player.dispatchEvent(new Event('stalled'));
    });
    await page.waitForTimeout(5500);

    await expect(c.pauseButton).toBeVisible();
    await expect(c.loadingMsg).toBeHidden();
    await expect(c.errorMsg).toBeHidden();
    await expect(page).toHaveTitle(/FIP/);
  });

  test('recovers by itself after the connection drops and comes back (HLS)', async ({ page }) => {
    // Real timings: ~12s of buffer drains, watchdog notices (~6s), retry
    // cycle runs, then recovery reconnects once the network is back.
    test.setTimeout(120_000);
    const c = ui(page);

    // Same mock as mockStreams, plus a switch that simulates the connection
    // dropping: every stream request just hangs.
    let connectionDown = false;
    await page.context().route(STREAM_URL_RE, async (route) => {
      if (connectionDown) return; // nothing answers anymore
      const url = route.request().url();
      if (url.endsWith('.m3u8')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/vnd.apple.mpegurl',
          body: [
            '#EXTM3U',
            '#EXT-X-VERSION:3',
            '#EXT-X-MEDIA-SEQUENCE:349685',
            '#EXT-X-TARGETDURATION:4',
            '#EXT-X-START:TIME-OFFSET=0',
            '#EXTINF:4.000,',
            '/accs3/fip/test-tone-349685.ts',
            '#EXTINF:4.000,',
            '/accs3/fip/test-tone-349686.ts',
            '#EXTINF:4.000,',
            '/accs3/fip/test-tone-349687.ts',
          ].join('\n'),
        });
        return;
      }
      if (url.includes('/accs3/fip/test-tone-')) {
        await route.fulfill({ status: 200, contentType: 'video/mp2t', body: HLS_TEST_SEGMENT });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'audio/mpeg', path: 'src/public/sounds/test-tone.mp3' });
    });

    await page.goto('/');
    await c.stationPicker.click();
    await page.getByRole('option', { name: 'FIP Radio France' }).click();
    await expect(c.pauseButton).toBeVisible({ timeout: 8000 });

    // The connection drops: playlist refreshes and segments stop answering.
    // The buffered audio drains, playback silently freezes — the app must
    // notice on its own (no 'error' event fires in this scenario).
    connectionDown = true;
    await expect(page).toHaveTitle(/^(Se încarcă\.\.\. FIP Radio France|Eroare)$/, { timeout: 45000 });

    // The connection comes back — the app must recover without any click
    connectionDown = false;
    await expect(c.pauseButton).toBeVisible({ timeout: 45000 });
    await expect(page).toHaveTitle('FIP Radio France');
  });

  // --- Station selector UI ---

  test('selecting a station from dropdown starts playing it', async ({ page }) => {
    const c = ui(page);
    await mockStreams(page);
    await page.goto('/');

    await c.stationPicker.click();
    await expect(c.stationList).toBeVisible();

    await page.getByRole('option', { name: 'Europa FM' }).click();

    // Selector closes and the chosen station starts playing
    await expect(c.stationList).toBeHidden();
    await expect(c.pauseButton).toBeVisible({ timeout: 8000 });
    await expect(page).toHaveTitle(/Europa FM/);
  });

  test('clicking outside closes the selector', async ({ page }) => {
    const c = ui(page);
    await page.goto('/');

    await c.stationPicker.click();
    await expect(c.stationList).toBeVisible();

    // Click on body (outside selector)
    await page.locator('body').click({ position: { x: 10, y: 10 } });
    await expect(c.stationList).toBeHidden();
  });

  test('Escape closes the selector after opening it with the mouse', async ({ page }) => {
    const c = ui(page);
    await page.goto('/');

    await c.stationPicker.click();
    await expect(c.stationList).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(c.stationList).toBeHidden();
  });

  test('keyboard arrows navigate the selector after opening it with the mouse', async ({ page }) => {
    const c = ui(page);
    await mockStreams(page);
    await page.goto('/');

    await c.stationPicker.click();
    await expect(c.stationList).toBeVisible();
    await expect(c.stationOptions.first()).toBeFocused();

    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');

    await expect(page).toHaveTitle(/Europa/, { timeout: 8000 });
    await expect(c.stationPicker).toBeFocused();
  });

  test('opening selector focuses the selected station', async ({ page }) => {
    const c = ui(page);
    await page.addInitScript(() => {
      localStorage.setItem('lastRadioIndex', '2');
    });
    await page.goto('/');

    await c.stationPicker.click();
    await expect(c.stationList).toBeVisible();
    await expect(c.stationOptions.nth(2)).toBeFocused();
  });

  test('ArrowDown keeps the closed selector available for remote focus navigation', async ({ page }) => {
    const c = ui(page);
    await page.goto('/');

    await c.stationPicker.focus();
    await page.keyboard.press('ArrowDown');

    await expect(c.stationList).toBeHidden();
  });

  test('keyboard users can open and navigate the selector from the poster', async ({ page }) => {
    const c = ui(page);
    await mockStreams(page);
    await page.goto('/');

    await expect(c.posterButton).toHaveAttribute('aria-expanded', 'false');
    await c.posterButton.focus();
    await page.keyboard.press('Enter');
    await expect(c.stationList).toBeVisible();
    await expect(c.posterButton).toHaveAttribute('aria-expanded', 'true');

    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');

    await expect(page).toHaveTitle(/Europa/, { timeout: 8000 });
    await expect(c.posterButton).toHaveAttribute('aria-expanded', 'false');
    await expect(c.posterButton).toBeFocused();
  });

  test('keyboard users can reload the page from the logo', async ({ page }) => {
    const c = ui(page);
    await page.goto('/');

    await c.logoButton.focus();

    await Promise.all([
      page.waitForEvent('load'),
      page.keyboard.press('Enter'),
    ]);

    // Back to a fresh idle page
    await expect(c.playButton).toBeVisible();
  });

  test('keyboard users can select a station and dismiss without changing selection', async ({ page }) => {
    const c = ui(page);
    await mockStreams(page);
    await page.goto('/');

    await c.stationPicker.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');

    await expect(page).toHaveTitle(/Europa/, { timeout: 8000 });
    await expect(c.stationPicker).toBeFocused();

    await c.stationPicker.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');

    // Dismissing without choosing keeps the current station
    await expect(page).toHaveTitle(/Europa/);
  });

  test('ArrowLeft and ArrowRight close the open selector', async ({ page }) => {
    const c = ui(page);
    await page.goto('/');

    await c.stationPicker.focus();
    await page.keyboard.press('Enter');
    await expect(c.stationList).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await expect(c.stationList).toBeHidden();
    await expect(c.stationPicker).toBeFocused();

    await page.keyboard.press('Enter');
    await expect(c.stationList).toBeVisible();
    await page.keyboard.press('ArrowLeft');
    await expect(c.stationList).toBeHidden();
    await expect(c.stationPicker).toBeFocused();
  });

  // --- Error state ---

  test('shows error state when stream fails', async ({ page }) => {
    const c = ui(page);
    await mockStreamsError(page);
    await page.goto('/');

    await c.playButton.click();

    // Should eventually show error message (after retry cycle)
    // Retry cycle: loading(6s) + retry delay(3s) + loading(6s) = ~15s worst case
    await expect(c.errorMsg).toBeVisible({ timeout: 25000 });
    await expect(page).toHaveTitle('Eroare');
    await expectStaticFavicons(page);

    // In error state, stop button is visible (error/recovering both show stop)
    await expect(c.stopButton).toBeVisible();
  });

  // --- localStorage persistence ---

  test('saves and restores last played station', async ({ page }) => {
    const c = ui(page);
    await mockStreams(page);
    await page.goto('/');

    // Open selector and pick "Digi FM" (3rd station, index 2)
    await c.stationPicker.click();
    await page.getByRole('option', { name: 'Digi FM' }).click();

    // Wait for playing state — the station is only remembered once it plays
    await expect(c.pauseButton).toBeVisible({ timeout: 8000 });

    await page.reload();

    // The restored station shows in the title while idle, ready to play
    await expect(page).toHaveTitle(/Digi FM/, { timeout: 5000 });
    await expect(c.playButton).toBeVisible();
  });

  test('ignores invalid saved station index', async ({ page }) => {
    const c = ui(page);
    await page.addInitScript(() => {
      localStorage.setItem('lastRadioIndex', '999');
    });
    await page.goto('/');
    const stationCount = await getStationCount(page);

    await expect(c.playButton).toBeVisible();
    await expect(page).toHaveTitle(/Coji Radio Player/);

    await c.stationPicker.click();
    await expect(c.stationOptions).toHaveCount(stationCount);
  });

  // --- Loading / Error messages ---

  test('loading message appears during stream connection', async ({ page }) => {
    const c = ui(page);
    // Streams never answer — the app stays in the loading state
    await mockStreamsHang(page);
    await page.goto('/');

    await c.playButton.click();

    await expect(c.loadingMsg).toBeVisible({ timeout: 3000 });
    await expect(c.loadingMsg).toContainText('Kiss FM');
  });

  // --- Accessibility ---

  test('all control buttons have aria-labels', async ({ page }) => {
    await page.goto('/');

    for (const id of ['playButton', 'pauseButton', 'stopButton', 'prevButton', 'nextButton', 'new_selector__button']) {
      const label = await page.locator(`#${id}`).getAttribute('aria-label');
      expect(label, `${id} should have aria-label`).toBeTruthy();
    }
  });

  test('page has a main landmark', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('main')).toBeVisible();
  });
});

// -------------------------------------------------------------------
// Offline — cached resources
// -------------------------------------------------------------------

test.describe('Offline — cached resources', () => {

  // Must match LABELS in script.js
  const LABELS = {
    appName: 'Coji Radio Player',
    loading: 'Se încarcă...',
    error:   'Eroare',
  };

  // Minimal valid 1×1 PNG so fetch().blob() produces a renderable image
  const PIXEL_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
    'base64',
  );

  test.beforeEach(async ({ page }) => {
    await page.route(/res\.cloudinary\.com/, (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: PIXEL_PNG }));
  });

  // The poster is the user's main visual feedback — it must render even offline.
  async function expectPosterRendered(page) {
    await page.waitForFunction(() => {
      const img = document.querySelector('#posterImage img');
      return img.complete && img.naturalWidth > 0;
    }, { timeout: 5000 });
  }

  // --- Images ---

  test('all 3 status images are fetched on page load so they can work offline', async ({ page }) => {
    const fetchedUrls = [];
    await page.route(/res\.cloudinary\.com/, (route) => {
      fetchedUrls.push(route.request().url());
      route.fulfill({ status: 200, contentType: 'image/png', body: PIXEL_PNG });
    });

    await page.goto('/');

    for (const text of Object.values(LABELS)) {
      const encoded = encodeURIComponent(text);
      await expect
        .poll(() => fetchedUrls.some(u => u.includes(text) || u.includes(encoded)), {
          message: `should fetch image for "${text}"`,
          timeout: 5000,
        })
        .toBe(true);
    }
  });

  test('error and idle images render offline via SW cache', async ({ page }) => {
    const c = ui(page);
    await mockStreams(page);

    await page.goto('/');
    const stationCount = await getStationCount(page);

    // Play a station, then wait (synchronization only) until the status
    // images actually landed in the cache before cutting the network.
    await c.playButton.click();
    await expect(c.pauseButton).toBeVisible({ timeout: 8000 });
    await page.waitForFunction(async (count) => {
      const cache = await caches.open('radio-images-v3');
      return (await cache.keys()).length >= count;
    }, stationCount + 3, { timeout: 10000 });

    await page.context().setOffline(true);

    // --- Error image (nextButton offline → error state) ---
    await c.nextButton.click();
    await expect(c.errorMsg).toBeVisible({ timeout: 3000 });
    await expectPosterRendered(page);

    // --- Idle / default image (stop → idle) ---
    await c.stopButton.click();
    await expect(c.playButton).toBeVisible();
    await expectPosterRendered(page);
  });

  // --- Sounds ---
  // A headless test can't literally *hear* the loading/error feedback, so
  // these observe the closest user-level signals: the sound is actively
  // playing, and no network was needed to play it.

  test('loading sound plays without any sound network request', async ({ page }) => {
    const c = ui(page);
    await mockStreamsHang(page);

    await page.goto('/');
    await waitForSoundBlobs(page);
    const lateSoundRequests = await blockLateSoundRequests(page);

    await c.playButton.click();
    await expect(c.loadingMsg).toBeVisible({ timeout: 3000 });
    await expectSoundPlaying(page, 'loadingNoise');

    expect(lateSoundRequests).toEqual([]);
  });

  test('offline station change plays the error sound, not the loading one', async ({ page }) => {
    const c = ui(page);
    await page.goto('/');
    await waitForSoundBlobs(page);
    await page.context().setOffline(true);

    await c.nextButton.click();
    await expect(c.errorMsg).toBeVisible({ timeout: 3000 });
    await expectSoundPlaying(page, 'errorNoise');

    // The loading sound hands off gracefully: it may keep playing for the few
    // ms until the error sound actually produces audio (iOS session handoff),
    // but once the error sound is on, the loading one must fall silent.
    await page.waitForFunction(() => document.getElementById('loadingNoise').paused, { timeout: 3000 });
  });

  test('error sound plays while offline, with no sound network request', async ({ page }) => {
    const c = ui(page);
    await mockStreams(page);

    await page.goto('/');
    await c.playButton.click();
    await expect(c.pauseButton).toBeVisible({ timeout: 8000 });

    await waitForSoundBlobs(page);
    const lateSoundRequests = await blockLateSoundRequests(page);

    await page.context().setOffline(true);

    await c.nextButton.click();
    await expect(c.errorMsg).toBeVisible({ timeout: 3000 });

    await expectSoundPlaying(page, 'errorNoise');
    expect(lateSoundRequests).toEqual([]);
  });

  test('loading sound plays while the next station is still connecting', async ({ page }) => {
    const c = ui(page);
    // Stream mock with a flag to simulate slow/stuck response
    let blockStream = false;
    await page.context().route(
      STREAM_URL_RE,
      async (route) => {
        if (blockStream) return; // never respond → stays in loading
        await route.fulfill({
          status: 200,
          contentType: 'audio/mpeg',
          path: 'src/public/sounds/test-tone.mp3',
        });
      },
    );

    await page.goto('/');
    await c.playButton.click();
    await expect(c.pauseButton).toBeVisible({ timeout: 8000 });

    await waitForSoundBlobs(page);
    const lateSoundRequests = await blockLateSoundRequests(page);

    // Block stream so next station stays in loading state
    blockStream = true;

    await c.nextButton.click();
    await expect(c.loadingMsg).toBeVisible({ timeout: 3000 });

    await expectSoundPlaying(page, 'loadingNoise');
    expect(lateSoundRequests).toEqual([]);
  });

  test('sounds and error image work offline without prior play (SW pre-cache)', async ({ page }) => {
    const c = ui(page);
    await page.goto('/');

    // Synchronization only: wait for the SW to activate and pre-cache sounds
    await page.waitForFunction(() =>
      navigator.serviceWorker.ready.then(reg => reg.active !== null),
      { timeout: 10000 }
    );
    await page.waitForFunction(async () => {
      const cache = await caches.open('radio-sounds-v3');
      const keys = await cache.keys();
      return keys.length >= 2;
    }, { timeout: 10000 });

    // Go offline WITHOUT ever pressing play
    await page.context().setOffline(true);

    // Click next — should show the error with sound + image, all from cache
    await c.nextButton.click();
    await expect(c.errorMsg).toBeVisible({ timeout: 3000 });
    await expectPosterRendered(page);
    await expectSoundPlaying(page, 'errorNoise');

    // Stop — should show idle image offline
    await c.stopButton.click();
    await expect(c.playButton).toBeVisible();
    await expectPosterRendered(page);
  });
});

// Deliberate white-box exception: a stale-cache regression manifests as the
// WRONG audio playing, which a headless test cannot hear. Inspecting the
// cache contents is the only practical way to guard it.
test.describe('Sound cache versioning', () => {
  test.use({ serviceWorkers: 'block' });

  test('sound preload ignores stale entries from older sound caches', async ({ page }) => {
    await page.goto('/manifest.json');

    await page.evaluate(async (soundCacheName) => {
      await caches.delete(soundCacheName);
      const oldCache = await caches.open('radio-sounds-stale');
      await Promise.all(
        ['loading-low', 'error-low'].map((name) =>
          oldCache.put(
            new URL(`./sounds/${name}.mp3`, location.href).href,
            new Response(`stale-${name}`, { headers: { 'Content-Type': 'audio/mpeg' } }),
          )
        )
      );
    }, SOUND_CACHE_NAME);

    await page.route(/res\.cloudinary\.com/, (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.alloc(0) }));
    await page.route(SOUND_URL_RE, (route) => {
      const isLoading = route.request().url().includes('loading-low');
      route.fulfill({
        status: 200,
        contentType: 'audio/mpeg',
        body: isLoading ? 'fresh-loading' : 'fresh-error',
      });
    });

    await page.goto('/');
    await waitForSoundBlobs(page);

    const cachedBodies = await page.evaluate(async (soundCacheName) => {
      const cache = await caches.open(soundCacheName);
      const loading = await cache.match(new URL('./sounds/loading-low.mp3', location.href).href);
      const error = await cache.match(new URL('./sounds/error-low.mp3', location.href).href);
      return {
        loading: await loading?.text(),
        error: await error?.text(),
      };
    }, SOUND_CACHE_NAME);

    expect(cachedBodies).toEqual({
      loading: 'fresh-loading',
      error: 'fresh-error',
    });
  });
});

// The user's core promise: once they pressed play, the app must never sit in
// silence. If the network dies mid-playback the OS pauses the dead stream
// element — the app must treat that as a failure (audible loading → error),
// NOT as the user pressing pause.
test.describe('Offline mid-playback — always audible', () => {

  test('going offline while playing keeps a sound on and recovers by itself', async ({ page }) => {
    test.setTimeout(60_000);
    const c = ui(page);

    let connectionDown = false;
    await page.context().route(STREAM_URL_RE, async (route) => {
      if (connectionDown) {
        await route.abort('internetdisconnected');
        return;
      }
      await route.fulfill({ status: 200, contentType: 'audio/mpeg', path: 'src/public/sounds/test-tone.mp3' });
    });

    await page.goto('/');
    await waitForSoundBlobs(page);

    await c.playButton.click();
    await expect(c.pauseButton).toBeVisible({ timeout: 8000 });

    // The connection drops, and — like on a phone — the OS pauses the dead
    // stream element. (Calling pause() on the element IS the OS behaviour;
    // same environment-simulation approach as the 'stalled' test above.)
    connectionDown = true;
    await page.context().setOffline(true);
    await page.locator('#player').evaluate((el) => el.pause());

    // NOT the paused UI: the app announces the problem (audible retry runs
    // first, then the offline retry lands in error) instead of going mute.
    // Tone-swap design (R4b): the error tone sounds through whichever
    // feedback element is live — mid-playback that is the loading element
    // carrying the error tone, so assert "a feedback sound is on", not an id.
    await expect(c.errorMsg).toBeVisible({ timeout: 10000 });
    await expect(c.playButton).toBeHidden();
    await page.waitForFunction(() =>
      ['loadingNoise', 'errorNoise'].some((id) => !document.getElementById(id).paused),
      { timeout: 3000 });

    // The network comes back — the radio recovers with no click
    connectionDown = false;
    await page.context().setOffline(false);
    await expect(c.pauseButton).toBeVisible({ timeout: 45000 });
  });

  test('pausing on purpose stays paused — even if the app is offline', async ({ page }) => {
    test.setTimeout(60_000);
    const c = ui(page);
    await mockStreams(page);

    await page.goto('/');
    await c.playButton.click();
    await expect(c.pauseButton).toBeVisible({ timeout: 8000 });

    await c.pauseButton.click();
    await page.context().setOffline(true);

    // A deliberate pause is respected: play control shows, no error, no sounds
    await expect(c.playButton).toBeVisible();
    await expect(page).toHaveTitle('Kiss FM');
    await expectStaticFavicons(page);
    await page.waitForTimeout(4000); // enough for any misfired retry to surface
    await expect(c.playButton).toBeVisible();
    await expect(c.errorMsg).toBeHidden();
    await expect(c.loadingMsg).toBeHidden();
  });
});
