import { setTimeout as sleep } from 'node:timers/promises';
import { icyParser } from '../src/js/icy.js';
import { parseStreamTitle, type RadioTrack, type Station } from '../src/js/radioTrack.js';
import { feeds, parseFeed } from './radioTrack.js';
import { streamFormat, type StreamAudio } from './streamAudio.js';

type Listener = (song: RadioTrack | null) => void;

// These streams only carry empty titles or station IDs. FIP uses HLS.
const feedOnly = new Set(['europa-fm', 'digi-fm', 'virgin-radio-romania', 'profm', 'dance-fm', 'fip-radio-france']);

async function readFeed(station: Station, signal: AbortSignal) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(feeds[station.id], {
      signal: AbortSignal.any([signal, controller.signal]), redirect: 'error',
    });
    if (response.status !== 200 || !response.body) return null;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) return parseFeed(station, text + decoder.decode());
      size += value.length;
      if (size >= 1_000_000) return null;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

async function followFeed(station: Station, signal: AbortSignal, publish: Listener) {
  while (!signal.aborted) {
    const song = await readFeed(station, signal);
    if (signal.aborted) break;
    publish(song);
    await sleep(20_000, undefined, { signal }).catch(() => {});
  }
}

async function followStream(station: Station, channel: Channel, onTitle: Listener) {
  const { signal } = channel.controller;
  const controller = new AbortController();
  let timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch(station.url, {
      signal: AbortSignal.any([signal, controller.signal]),
      headers: { 'Icy-MetaData': '1' },
      redirect: 'error',
    });
    const interval = Number(response.headers.get('icy-metaint'));
    if (response.status !== 200 || !response.body || !Number.isInteger(interval) ||
        interval <= 0 || interval > 65536) return;
    const format = streamFormat(response.headers);
    const audio = format ? (part: Uint8Array) => channel.audio?.write(format, part) : undefined;
    const reader = response.body.getReader();
    let first = true;
    const parse = icyParser(interval, title => {
      clearTimeout(timeout);
      timeout = setTimeout(() => controller.abort(), 15_000);
      if (first || title !== null) onTitle(title ? parseStreamTitle(station, title) : null);
      first = false;
    });
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      parse(value, audio);
    }
  } catch {
    // A disconnected or silent metadata stream is retried independently of playback.
  } finally {
    channel.audio?.reset();
    clearTimeout(timeout);
    controller.abort();
  }
}

async function monitor(station: Station, channel: Channel, publish: Listener) {
  const { signal } = channel.controller;
  if (feedOnly.has(station.id)) return followFeed(station, signal, publish);
  let fallback: AbortController | undefined;
  function onTitle(song: RadioTrack | null) {
    if (signal.aborted) return;
    if (song || !feeds[station.id]) {
      fallback?.abort();
      fallback = undefined;
      publish(song);
    } else if (!fallback) {
      fallback = new AbortController();
      void followFeed(station, AbortSignal.any([signal, fallback.signal]), publish);
    }
  }
  while (!signal.aborted) {
    await followStream(station, channel, onTitle);
    if (signal.aborted) break;
    onTitle(null);
    await sleep(10_000, undefined, { signal }).catch(() => {});
  }
}

type Channel = {
  controller: AbortController;
  audio?: StreamAudio;
  listeners: Set<Listener>;
  song?: RadioTrack | null;
};

// A Vercel instance may serve several listeners concurrently. Share one
// upstream connection per station, and stop it as soon as the last one leaves.
const channels = new Map<string, Channel>();

export function subscribe(station: Station, listener: Listener, audio?: StreamAudio) {
  let channel = channels.get(station.id);
  if (!channel) {
    const entry: Channel = { controller: new AbortController(), listeners: new Set() };
    channels.set(station.id, entry);
    channel = entry;
    void monitor(station, entry, song => {
      const previous = entry.song;
      if (previous !== undefined && previous?.artist === song?.artist && previous?.title === song?.title) return;
      entry.song = song;
      for (const send of entry.listeners) send(song);
    });
  }
  if (audio) channel.audio = audio;
  channel.listeners.add(listener);
  if (channel.song !== undefined) listener(channel.song);
  return () => {
    if (audio && channel.audio === audio) {
      channel.audio = undefined;
      audio.reset();
    }
    if (channel.listeners.delete(listener) && channel.listeners.size === 0) {
      channels.delete(station.id);
      channel.controller.abort();
    }
  };
}
