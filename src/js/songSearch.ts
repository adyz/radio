import { el } from './dom';
import { artworkFeeds, matchesTrack, type RadioTrack } from './radioTrack';

const dialog = el<HTMLDialogElement>('songSearch');
const cover = el('searchCover');
const store = el<HTMLAnchorElement>('itunesStore');

type Artwork = { src: string; storeUrl?: string };
type StoreTrack = {
  kind: string; artistName: string; trackName: string; trackPrice: number;
  collectionId: number; trackId: number; artworkUrl100: string;
};

async function findCover(station: string, song: RadioTrack): Promise<Artwork | undefined> {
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
      if (step?.visual?.startsWith('https://www.radiofrance.fr/')) return { src: step.visual };
    } else {
      const item = data.data.find((row: { stream_id: number }) => row.stream_id === 1)?.track;
      const url = item?.cover?.url;
      if (item?.is_song === true && matchesTrack(song, item.title, item.artist) &&
          typeof url === 'string' && url.startsWith(new URL(feed).origin + '/') && !url.includes('/defaults/')) return { src: url };
    }
    return;
  }

  // Only display iTunes artwork alongside a link to that exact song in the store.
  const params = new URLSearchParams({
    term: song.artist + ' ' + song.title, country: 'ro', media: 'music', entity: 'song', limit: '20',
  });
  const response = await fetch('https://itunes.apple.com/search?' + params, options);
  if (!response.ok) return;
  const { results }: { results: StoreTrack[] } = await response.json();
  const match = results.find(item => item.kind === 'song' && item.trackPrice > 0 &&
    matchesTrack(song, item.trackName, item.artistName) &&
    Number.isSafeInteger(item.collectionId) && Number.isSafeInteger(item.trackId) &&
    /^https:\/\/[\w.-]+\.mzstatic\.com\//.test(item.artworkUrl100));
  if (!match) return;
  return {
    src: match.artworkUrl100,
    storeUrl: `https://itunes.apple.com/ro/album/id${match.collectionId}?i=${match.trackId}&app=itunes`,
  };
}

let lastSearch: { id: string; result: Promise<Artwork | undefined>; time: number } | undefined;
let nextCatalogLookup = 0;

export async function showSongSearch(station: string, song: RadioTrack) {
  // Keep the selected song even if the radio advances while the dialog is open.
  el('searchTitle').textContent = song.title;
  el('searchArtist').textContent = song.artist;
  const term = encodeURIComponent(song.artist + ' ' + song.title);
  el<HTMLAnchorElement>('searchSpotify').href = 'https://open.spotify.com/search/' + term;
  el<HTMLAnchorElement>('searchYouTube').href = 'https://www.youtube.com/results?search_query=' + term;
  el<HTMLAnchorElement>('searchApple').href = 'https://music.apple.com/search?term=' + term;
  store.hidden = true;
  store.removeAttribute('href');
  const image = new Image();
  image.alt = '';
  image.hidden = true;
  image.referrerPolicy = 'no-referrer';
  image.className = 'absolute inset-0 size-full object-contain';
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
      nextCatalogLookup = time + 3000; // Apple allows approximately 20 searches per minute.
    }
    lastSearch = { id, time, result: findCover(station, song).catch(() => undefined) };
  }
  const artwork = await lastSearch.result;
  if (!artwork || !image.isConnected || !dialog.open) return;
  if (artwork.storeUrl) {
    store.href = artwork.storeUrl;
    store.hidden = false;
  }
  image.src = artwork.src;
}

dialog.addEventListener('click', event => {
  const target = event.target as Element;
  if (target === dialog || target.closest('a,button')) dialog.close();
});
