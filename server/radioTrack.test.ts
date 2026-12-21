import { describe, expect, it } from 'vitest';
import stations from '../src/stations.json';
import { parseFeed } from './radioTrack';
import { compareTrackText, parseStreamTitle } from '../src/js/radioTrack';

describe('preview track comparison', () => {
  const radio = { artist: 'Michael Buble', title: 'Sway' };
  it.each([
    ['Michael Bublé', 'SWAY!', 'Coincid'],
    ['Other', 'Sway', 'Același titlu'],
    ['Michael Bublé', 'Sway (Live)', 'Același artist'],
    ['Sway', 'Michael Bublé', 'Artist și titlu inversate'],
    ['Other', 'Different', 'Titluri diferite'],
  ])('compares %s and %s', (artist, title, result) => {
    expect(compareTrackText(radio, { artist, title })).toBe(result);
  });
});

const station = (id: string) => stations.find(s => s.id === id)!;

describe('ICY titles', () => {
  it('strips the station prefix, decodes entities and keeps remix names', () => {
    expect(parseStreamTitle(station('magic-fm'), 'MagicFM - A &amp; B – Don&#039;t Stop - Live Remix'))
      .toEqual({ artist: 'A & B', title: "Don't Stop - Live Remix" });
    expect(parseStreamTitle(station('vanilla-radio-smooth'), '  A  feat. B — It’s a Song  '))
      .toEqual({ artist: 'A feat. B', title: 'It’s a Song' });
  });

  it.each([
    ['kiss-fm', 'KissFM Live! - #1 Hit Radio'],
    ['rock-fm', 'RockFM Live! - It Rocks!'],
    ['radio-romania-actualitati', 'Radio Romania - Actualitati - 2026'],
    ['radio-pro-b-romania', 'www.radioprob.ro'],
    ['radio-guerrilla', 'Radio Guerrilla'],
    ['urban-fm', 'Esti pe Urban FM Online'],
    ['magic-fm', 'Magic FM - Publicitate'],
    ['europa-fm', ''],
    ['profm', 'Artist - ' + 'x'.repeat(241)],
  ])('ignores branding, ads and invalid titles on %s', (id, line) => {
    expect(parseStreamTitle(station(id), line)).toBeNull();
  });
});

describe('broadcaster feeds', () => {
  it('only accepts recent music on the main channel', () => {
    const row = { stream_id: 1, track: { artist: 'A', title: 'B', is_song: true }, updated_at: '1970-01-01T00:02:00Z' };
    const json = () => JSON.stringify({ data: [{ stream_id: 5, track: { ...row.track, title: 'Other' } }, row] });
    expect(parseFeed(station('kiss-fm'), json(), 200_000)).toEqual({ artist: 'A', title: 'B' });
    expect(parseFeed(station('magic-fm'), json(), 1_100_000)).toBeNull();
    row.track.is_song = false;
    expect(parseFeed(station('rock-fm'), json(), 200_000)).toBeNull();
  });

  it('never substitutes an earlier song for a bad current one', () => {
    const history = '{"songs":[{"artist":"%url(utf8(%PACKET.NAME))","track":"Test"},{"artist":"Vechi","track":"Altceva"}]}';
    expect(parseFeed(station('europa-fm'), history)).toBeNull();
    expect(parseFeed(station('virgin-radio-romania'), '{"songs":[{"artist":"A","track":"B"}]}'))
      .toEqual({ artist: 'A', title: 'B' });
    expect(parseFeed(station('europa-fm'), '<html>Unavailable</html>')).toBeNull();
  });

  it.each([
    ['profm', '2026-01-10 14:02:00', '2026-01-10T12:03:00Z'],
    ['dance-fm', '2026-07-10 15:02:00', '2026-07-10T12:03:00Z'],
  ])('uses Bucharest local time when checking %s for stale data', (id, cr_date, now) => {
    const json = JSON.stringify({ success: true, songs: [{ song: 'A - B', cr_date }] });
    expect(parseFeed(station(id), json, Date.parse(now))).toEqual({ artist: 'A', title: 'B' });
    expect(parseFeed(station(id), json, Date.parse(now) + 3600_000)).toBeNull();
    expect(parseFeed(station(id), json, Date.parse(now) - 3600_000)).toBeNull();
  });

  it('checks Guerrilla age and station jingles', () => {
    const radio = station('radio-guerrilla');
    expect(parseFeed(radio, '[{"titlu":"Radio Guerrilla","artist":"binili învinge!"}]')).toBeNull();
    expect(parseFeed(radio, '[{"titlu":"B","artist":"A","interval":950}]')).toBeNull();
    expect(parseFeed(radio, '[{"titlu":"B","artist":"A","interval":24}]')).toEqual({ artist: 'A', title: 'B' });
  });

  it('only reads the explicitly marked live field on HTML pages', () => {
    const html = '<span class="stream-track" style="min-width:170px">A - B</span><b>Altă melodie</b>';
    expect(parseFeed(station('digi-fm'), html)).toEqual({ artist: 'A', title: 'B' });
    const national = station('national-fm');
    expect(parseFeed(national, html)).toBeNull();
    expect(parseFeed(national, '<b class="standout-text live-stamp">LIVE</b> <b>Elena - Ochii tăi căprui</b>'))
      .toEqual(parseStreamTitle(national, 'Ochii tăi căprui - Elena'));
  });

  it('selects the most recently started live FIP song, respecting end times', () => {
    const fip = station('fip-radio-france');
    const json = JSON.stringify({ steps: {
      next: { embedType: 'song', start: 300, end: 400, authors: 'Next', title: 'Future' },
      live: { embedType: 'song', start: 198, end: 255, highlightedArtists: ['A', 'B'], title: 'Live' },
      talk: { embedType: 'show', start: 199, end: 300, authors: 'Presenter', title: 'Talk' },
      past: { embedType: 'song', start: 90, end: 205, authors: 'Past', title: 'Old' },
    } });
    expect(parseFeed(fip, json, 200_000)).toEqual({ artist: 'A, B', title: 'Live' });
    expect(parseFeed(fip, json, 255_000)).toBeNull();
    expect(parseFeed(fip, json, 300_000)).toEqual({ artist: 'Next', title: 'Future' });
  });
});
