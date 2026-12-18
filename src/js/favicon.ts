import { logoButton } from './dom';

type Pulse = 'playing' | 'loading';
type FaviconMode = 'static' | Pulse;

const red = [233, 93, 93]; // #e95d5d
const pulses = {
  playing: { target: [245, 239, 185], interval: 120 }, // Coji cream, 2.4 s per pulse
  loading: { target: [255, 255, 255], interval: 60 },  // White, 1.2 s per pulse
};

const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]')!;
const originalHref = icon.getAttribute('href')!;
const fallbacks = [...document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')]
  .filter(link => link !== icon);
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let mode: FaviconMode = 'static';
let timer: number | undefined;

// Reuse the header geometry and theme without animating the header itself.
// Build one short loop per transition, so the timer only swaps cached URLs.
function makeFrames(animation: Pulse): string[] {
  const logo = logoButton.querySelector('svg')!;
  const frame = logo.cloneNode(true) as SVGSVGElement;
  const disc = frame.querySelector('path')!;
  const dot = frame.querySelector('circle')!;
  disc.setAttribute('fill', getComputedStyle(logo).fill);

  const serializer = new XMLSerializer();
  const { target } = pulses[animation];
  const steps = 10;
  const frames = Array.from({ length: steps + 1 }, (_, index) => {
    const mix = (1 - Math.cos(Math.PI * index / steps)) / 2;
    const rgb = red.map((channel, i) => Math.round(channel + (target[i] - channel) * mix));
    dot.setAttribute('fill', `rgb(${rgb.join(',')})`);
    return 'data:image/svg+xml,' + encodeURIComponent(serializer.serializeToString(frame));
  });
  return frames.concat(frames.slice(1, -1).reverse());
}

function render() {
  window.clearInterval(timer);
  if (mode === 'static' || reducedMotion.matches) {
    if (timer !== undefined) {
      icon.setAttribute('href', originalHref);
      icon.before(...fallbacks);
      timer = undefined;
    }
    return;
  }

  const frames = makeFrames(mode);
  // Chromium prefers an exact-size ICO over a scalable SVG, even as it changes.
  for (const link of fallbacks) link.remove();
  let index = 0;
  icon.href = frames[index];
  // The tab icon stays visible when another page is active and rAF is suspended.
  timer = window.setInterval(() => {
    index = (index + 1) % frames.length;
    icon.href = frames[index];
  }, pulses[mode].interval);
}

export function updateFavicon(next: FaviconMode) {
  if (mode === next) return;
  mode = next;
  render();
}

reducedMotion.addEventListener('change', render);
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', render);
