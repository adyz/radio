// This experiment is confined to its own Vercel Preview and explicit local runs.
// Both Vite and the SSE handler use this decision. No client query can enable it.
export function compareTracks() {
  if (process.env.VERCEL_ENV === 'preview') {
    return process.env.VERCEL_GIT_COMMIT_REF === 'codex/compare-radio-shazam';
  }
  return !process.env.VERCEL_ENV && !process.env.VERCEL && process.env.COJI_COMPARE_TRACKS === '1';
}
