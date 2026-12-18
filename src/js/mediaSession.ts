/**
 * MediaSession integration (lock screen / Now Playing widget) + the state
 * presentation that travels with it (poster image, document title, loading
 * message text).
 *
 * iOS hands the media session to whichever <audio> element is audible and
 * resets the action handlers when that changes — so handlers are
 * re-registered on every state transition AND whenever a feedback sound
 * starts (see git history: d798cc9).
 */

import type { RadioCore, RadioState } from './radioCore';
import { isLoadingLike, isErrorLike, playbackStateFor } from './radioCore';
import { LABELS } from './labels';
import { cloudinaryImageUrl } from './cloudinary';
import { radioSelect, posterImage, loadingMsg, loadingNoise, errorNoise } from './dom';

// core reference — connected after createRadioCore(); updateMediaSession runs
// once during creation itself (initial setState('idle')), before the
// connection lands, and the `if (core)` runtime guards cover that window.
let core: RadioCore | null = null;
let hasRestoredStation = false;

/** Called before createRadioCore() so the initial 'idle' render is correct. */
export function initMediaSession(options: { hasRestoredStation: boolean }): void {
  hasRestoredStation = options.hasRestoredStation;
}

/** Called right after createRadioCore() — wires the core into the handlers. */
export function connectMediaSessionCore(radioCore: RadioCore): void {
  core = radioCore;
}

// Shared helper — registers all MediaSession action handlers.
// Called from both updateMediaSession() (every state transition) and
// reRegisterMediaSessionHandlers() (after sound-effect playback steals focus).
function registerMediaSessionHandlers() {
  navigator.mediaSession.setActionHandler('previoustrack', () => core?.prevRadio());
  navigator.mediaSession.setActionHandler('nexttrack',     () => core?.nextRadio());
  // Whether "pause" means pause or a full stop (while a feedback sound is
  // what's audible) is the machine's per-state decision, not ours.
  navigator.mediaSession.setActionHandler('pause', () => core?.pauseRadio());
  navigator.mediaSession.setActionHandler('play',          () => core?.resumeRadio());
  navigator.mediaSession.setActionHandler('seekbackward', null);
  navigator.mediaSession.setActionHandler('seekforward',  null);
}

// When loading/error sounds start playing, iOS hands media session to that
// <audio> element and resets all action handlers.  Re-register them here so
// the lock-screen shows prev/next instead of skip ±10 s.
// Also force playbackState='playing' so macOS doesn't briefly show "Not Playing"
// in the gap between pausing the main player and the sound effect producing audio.
function reRegisterMediaSessionHandlers() {
  if (!('mediaSession' in navigator) || !core) return;
  navigator.mediaSession.playbackState = 'playing';
  registerMediaSessionHandlers();
  // iOS picks up the sound effect's duration as "now playing" — clear it.
  clearPositionState();
}
loadingNoise.addEventListener('play', reRegisterMediaSessionHandlers);
loadingNoise.addEventListener('playing', reRegisterMediaSessionHandlers);
errorNoise.addEventListener('play', reRegisterMediaSessionHandlers);
errorNoise.addEventListener('playing', reRegisterMediaSessionHandlers);

// Tells the OS there's no seekable timeline (mobile browsers otherwise show
// the sound effect's finite duration as a countdown timer).
// Feature-detected once to avoid repeated exceptions on unsupported browsers.
let canClearPositionState = true;
function clearPositionState() {
  if (canClearPositionState) {
    try { navigator.mediaSession.setPositionState({}); } catch (_) { canClearPositionState = false; }
  }
}
clearPositionState();
// Mobile browsers re-read duration from the active <audio> element after the
// initial clear — re-clear on every timeupdate tick.
loadingNoise.addEventListener('timeupdate', clearPositionState);
errorNoise.addEventListener('timeupdate', clearPositionState);

// When a sound effect pauses (e.g. loadingSound.stop() after stream loaded),
// macOS briefly shows "Not Playing" because the active audio source just stopped.
// Re-assert playbackState so the OS doesn't flash "Not Playing" in the gap before
// it picks up audio from the main player.
function reassertPlaybackState() {
  if (!('mediaSession' in navigator) || !core) return;
  if (playbackStateFor(core.getState()) === 'playing') {
    navigator.mediaSession.playbackState = 'playing';
    clearPositionState();
  }
}
loadingNoise.addEventListener('pause', reassertPlaybackState);
errorNoise.addEventListener('pause', reassertPlaybackState);

// Song changes leave the station title, artwork and playback controls in place.
export function updatePlayingTrack(songTitle: string, songArtist: string) {
  const station = radioSelect.options[radioSelect.selectedIndex].text;
  const hasTrack = songTitle && songArtist;
  document.title = hasTrack ? `${station} | ${songArtist} – ${songTitle}` : station;
  const metadata = navigator.mediaSession?.metadata;
  if (metadata) metadata.artist = hasTrack ? `${songTitle} – ${songArtist}` : LABELS.appName;
}

export const updateMediaSession = (newState: RadioState) => {
  const title = radioSelect.options[radioSelect.selectedIndex].text;
  const isIdle = newState === 'idle';
  const isLoading = isLoadingLike(newState);
  const hasError = isErrorLike(newState);
  const isLive = newState === 'playing';

  const idleText = hasRestoredStation ? title : LABELS.appName;
  const displayText = isIdle ? idleText : isLoading ? LABELS.loading : hasError ? LABELS.error : title;

  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: isLoading ? `${LABELS.loading}${title}` : hasError ? `${LABELS.error} la încărcarea ${title}` : isIdle ? idleText : title,
      artist: LABELS.appName,
      artwork: [{ src: cloudinaryImageUrl(displayText, isLive) }]
    });

    // Re-register ALL action handlers on every state transition.
    // iOS resets them when a different <audio> element (loading/error sound)
    // becomes the active "now playing" source.
    if (core) {
      registerMediaSessionHandlers();
    }

    // Keep session alive during loading/error (sounds are playing via <audio>)
    navigator.mediaSession.playbackState = playbackStateFor(newState);

    // Clear position state for active/paused states — tells the OS there's no
    // seekable timeline, so it won't show a finite progress bar.
    if (playbackStateFor(newState) !== 'none') {
      clearPositionState();
    }
  }

  posterImage.querySelector('img')!.src = cloudinaryImageUrl(displayText, isLive);
  const loadingText = isLoading ? `${LABELS.loading} ${title}` : '';
  document.title = loadingText || displayText;
  loadingMsg.innerText = loadingText;
};
