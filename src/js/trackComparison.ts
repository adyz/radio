import { el } from './dom';
import { compareTrackText, type RadioTrack, type RecognizedTrack } from './radioTrack';
import { updatePlayingTrack } from './mediaSession';

function column(id: string) {
  const button = el<HTMLButtonElement>(id);
  const artist = button.querySelector<HTMLElement>('.source-artist')!;
  const title = button.querySelector<HTMLElement>('.source-title')!;
  const note = button.querySelector<HTMLElement>('.source-status')!;
  let changed = '';
  function render(song: RadioTrack | undefined, status: string) {
    const text = song ? `${song.artist} – ${song.title}` : '';
    if (button.title !== text) {
      changed = song ? new Date().toLocaleTimeString('ro-RO', { hour12: false }) : '';
    }
    const caption = status || changed;
    if (button.title === text && note.textContent === caption) return;
    button.disabled = !song;
    button.title = text;
    artist.textContent = song?.artist ?? '';
    title.textContent = song?.title ?? '';
    note.textContent = caption;
  }
  return { button, render };
}

export function createComparison() {
  el('trackSlot').toggleAttribute('data-compare', true);
  const panel = el('trackComparison');
  const result = el('comparisonResult');
  const diagnostics = el('shazamDiagnostics');
  const percent = new Intl.NumberFormat('ro-RO', {
    style: 'percent', signDisplay: 'exceptZero', maximumFractionDigits: 3,
  });
  const format = (value?: number) => value === undefined ? '—' : percent.format(value);
  const radio = column('compareRadio');
  const shazam = column('compareShazam');
  return {
    radio: radio.button,
    shazam: shazam.button,
    render(active: boolean, loading: boolean, broadcast: RadioTrack | undefined, match: RecognizedTrack | undefined, status: string) {
      panel.hidden = !active || (loading && !broadcast && !match);
      panel.toggleAttribute('data-loading', loading);
      radio.render(active ? broadcast : undefined, broadcast ? '' : 'Fără titlu');
      shazam.render(active ? match : undefined, status);
      const verdict = active && broadcast && match && !status ? compareTrackText(broadcast, match) : '';
      if (result.textContent !== verdict) result.textContent = verdict;
      result.toggleAttribute('data-match', verdict === 'Coincid');
      // Reconfirmations can change the measurements without changing the song.
      const info = active && match
        ? `Tempo ${format(match.timeskew)} · Frecvență ${format(match.frequencyskew)}` : '';
      if (diagnostics.textContent !== info) diagnostics.textContent = info;
      if (active && !loading) {
        const primary = broadcast ?? match;
        updatePlayingTrack(primary?.title ?? '', primary?.artist ?? '');
      }
    },
  };
}
