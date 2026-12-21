// Match the Python sampler's 12-second window and allowed stream formats.
export function streamFormat(headers: Headers) {
  const type = headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const bitrate = Number(headers.get('icy-br'));
  if (!type || !['audio/mpeg', 'audio/aac', 'audio/aacp'].includes(type) ||
      !Number.isInteger(bitrate) || bitrate < 32 || bitrate > 320) return;
  return { type, size: 12 * bitrate * 125 };
}

type Format = NonNullable<ReturnType<typeof streamFormat>>;
export type AudioSample = { type: string; bytes: Uint8Array<ArrayBuffer> };

// One writer and one recognition loop per station. Only ICY audio bytes enter
// this ring. Never concatenate samples across reconnects or long stalls.
export class StreamAudio {
  private ring?: Uint8Array<ArrayBuffer>;
  private type = '';
  private end = 0;
  private filled = 0;
  private updated = 0;
  private wake?: () => void;

  reset() {
    this.ring = undefined;
    this.filled = this.end = 0;
    this.wake?.();
  }

  write(format: Format, part: Uint8Array) {
    const now = Date.now();
    if (this.ring && (now - this.updated > 3000 || this.type !== format.type ||
        this.ring.length !== format.size)) this.reset();
    const ring = this.ring ??= new Uint8Array(format.size);
    this.type = format.type;
    this.updated = now;
    const data = part.length > ring.length ? part.subarray(-ring.length) : part;
    const first = Math.min(ring.length - this.end, data.length);
    ring.set(data.subarray(0, first), this.end);
    if (first < data.length) ring.set(data.subarray(first));
    this.end = (this.end + data.length) % ring.length;
    this.filled = Math.min(ring.length, this.filled + data.length);
    if (this.filled === ring.length) this.wake?.();
  }

  async sample(signal: AbortSignal): Promise<AudioSample | undefined> {
    const ring = this.ring;
    if (!ring || signal.aborted || Date.now() - this.updated > 3000) return;
    if (this.filled < ring.length) {
      // The first five seconds overlap playback. Allow the remaining seven
      // seconds plus one for network jitter, then use the direct sampler.
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          this.wake = undefined;
          resolve();
        };
        const timer = setTimeout(done, 8000);
        this.wake = done;
        signal.addEventListener('abort', done, { once: true });
      });
    }
    if (signal.aborted || this.ring !== ring || this.filled < ring.length) return;
    // Take a stable copy before the next network chunk can overwrite it.
    const bytes = new Uint8Array(ring.length);
    bytes.set(ring.subarray(this.end));
    bytes.set(ring.subarray(0, this.end), ring.length - this.end);
    return { type: this.type, bytes };
  }
}
