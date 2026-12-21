import { el } from './dom';
import type { RadioTrack } from './radioTrack';
import { updatePlayingTrack } from './mediaSession';

function column(id: string) {
  const button = el<HTMLButtonElement>(id);
  const artist = button.querySelector<HTMLElement>('.source-artist')!;
  const title = button.querySelector<HTMLElement>('.source-title')!;
  const note = button.querySelector<HTMLElement>('.source-status')!;
  function render(song: RadioTrack | undefined, status: string) {
    const text = song ? `${song.artist} – ${song.title}` : '';
    if (button.title === text && note.textContent === status) return;
    button.disabled = !song;
    button.title = text;
    artist.textContent = song?.artist ?? '';
    title.textContent = song?.title ?? '';
    note.textContent = status;
  }
  return { button, render };
}

export function createComparison() {
  el('trackSlot').toggleAttribute('data-compare', true);
  const panel = el('trackComparison');
  const radio = column('compareRadio');
  const shazam = column('compareShazam');
  return {
    radio: radio.button,
    shazam: shazam.button,
    render(active: boolean, broadcast: RadioTrack | undefined, match: RadioTrack | undefined, status: string) {
      panel.hidden = !active;
      radio.render(broadcast, broadcast ? '' : 'Fără titlu');
      shazam.render(match, status);
      if (active) {
        const primary = broadcast ?? match;
        updatePlayingTrack(primary?.title ?? '', primary?.artist ?? '');
      }
    },
  };
}
