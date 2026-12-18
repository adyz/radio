import { icyParser } from './icy';

// Keep the original media URL and decoder. Strip only the ICY framing from
// this one connection, passing the audio through with normal backpressure.
export async function streamWithTitles(request: Request, port: MessagePort) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  request.signal.addEventListener('abort', () => controller.abort(), { once: true });
  try {
    const response = await fetch(request.url, {
      headers: { 'Icy-MetaData': '1' },
      credentials: 'omit',
      signal: controller.signal,
    });
    const interval = Number(response.headers.get('icy-metaint'));
    if (response.status !== 200 || !response.body || !Number.isInteger(interval) ||
        interval <= 0 || interval > 65536) throw new Error('ICY unavailable');

    const parse = icyParser(interval, title => {
      if (title !== null) port.postMessage(title);
    });
    const audio = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, output) { parse(chunk, part => output.enqueue(part)); },
    }));
    port.postMessage(null); // The stream owns metadata, including silent blocks.
    return new Response(audio, {
      headers: {
        'Content-Type': response.headers.get('content-type') || 'audio/aac',
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    controller.abort();
    port.close();
    if (request.signal.aborted) throw error;
    return fetch(request);
  } finally {
    clearTimeout(timeout);
  }
}
