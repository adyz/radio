import { el } from './dom';
import { artworkFeeds, matchesTrack, type RadioTrack } from './radioTrack';

const dialog = el<HTMLDialogElement>('songSearch');
const cover = el('searchCover');

type Recording = {
  title: string;
  'artist-credit': { name: string; joinphrase?: string }[];
  releases?: { 'release-group'?: { id: string; 'primary-type'?: string; 'secondary-types'?: string[] } }[];
};

async function findCover(station: string, song: RadioTrack) {
  const options = { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(5000) } as const;
  const feed = artworkFeeds[station];
  if (feed) {
    const response = await fetch(feed, options);
    if (!response.ok) return;
    const data = await response.json();
    if (station === 'fip-radio-france') {
      type Step = { embedType: string; highlightedArtists?: string[]; authors: string; title: string; visual: string };
      const step = Object.values<Step>(data.steps).find(s => s.embedType === 'song' &&
        matchesTrack(song, s.title, s.highlightedArtists?.join(', ') ?? s.authors));
      if (step?.visual?.startsWith('https://www.radiofrance.fr/')) return step.visual;
    } else {
      const item = data.data.find((row: { stream_id: number }) => row.stream_id === 1)?.track;
      const url = item?.cover?.url;
      if (item?.is_song === true && matchesTrack(song, item.title, item.artist) &&
          typeof url === 'string' && url.startsWith(new URL(feed).origin + '/') && !url.includes('/defaults/')) return url;
    }
    return;
  }

  // For other stations, look up an exact artist/title match from the browser.
  const quote = (text: string) => '"' + text.replace(/["\\]/g, '\\$&') + '"';
  const params = new URLSearchParams({
    query: 'recording:' + quote(song.title) + ' AND artist:' + quote(song.artist) +
      ' AND status:official AND (release:' + quote(song.title) + '^4 OR primarytype:Album OR primarytype:Single OR primarytype:EP)',
    fmt: 'json', limit: '8',
  });
  const response = await fetch('https://musicbrainz.org/ws/2/recording?' + params, options);
  if (!response.ok) return;
  const { recordings }: { recordings: Recording[] } = await response.json();
  for (const recording of recordings) {
    const credit = recording['artist-credit'].map(a => a.name + (a.joinphrase ?? '')).join('');
    if (!matchesTrack(song, recording.title, credit)) continue;
    for (const release of recording.releases ?? []) {
      const group = release['release-group'];
      if (!group || group['secondary-types']?.length || !/^[a-f0-9-]{36}$/i.test(group.id)) continue;
      if (['Album', 'Single', 'EP'].includes(group['primary-type'] ?? '')) {
        return 'https://coverartarchive.org/release-group/' + group.id + '/front-250';
      }
    }
  }
}

let lastSearch: { id: string; result: Promise<string | undefined>; time: number } | undefined;
let nextCatalogLookup = 0;

export async function showSongSearch(station: string, song: RadioTrack) {
  // Keep the selected song even if the radio advances while the dialog is open.
  el('searchTitle').textContent = song.title;
  el('searchArtist').textContent = song.artist;
  const term = encodeURIComponent(song.artist + ' ' + song.title);
  el<HTMLAnchorElement>('searchSpotify').href = 'https://open.spotify.com/search/' + term;
  el<HTMLAnchorElement>('searchYouTube').href = 'https://www.youtube.com/results?search_query=' + term;
  el<HTMLAnchorElement>('searchApple').href = 'https://music.apple.com/search?term=' + term;
  const image = new Image();
  image.alt = '';
  image.hidden = true;
  image.referrerPolicy = 'no-referrer';
  image.className = 'absolute inset-0 size-full object-cover';
  image.onload = () => { image.hidden = false; };
  cover.querySelector('img')?.remove();
  cover.append(image);
  dialog.showModal();

  // Reuse a pending or recent lookup. The built-in note stays visible on any failure.
  const time = Date.now();
  const id = JSON.stringify([station, song.artist, song.title]);
  if (!lastSearch || lastSearch.id !== id || time - lastSearch.time > 60_000) {
    if (!artworkFeeds[station]) {
      if (time < nextCatalogLookup) return;
      nextCatalogLookup = time + 1000;
    }
    lastSearch = { id, time, result: findCover(station, song).catch(() => undefined) };
  }
  const url = await lastSearch.result;
  if (url && image.isConnected && dialog.open) image.src = url;
}

dialog.addEventListener('click', event => {
  const target = event.target as Element;
  if (target === dialog || target.closest('a,button')) dialog.close();
});
