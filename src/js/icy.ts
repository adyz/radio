// Each ICY block is preceded by exactly "interval" audio bytes and one
// length byte (in 16-byte units). Network chunks respect neither boundary.
export function icyParser(interval: number, onBlock: (title: string | null) => void) {
  let audioLeft = interval;
  let metadata: Uint8Array | undefined;
  let filled = 0;
  const decoder = new TextDecoder();

  return (bytes: Uint8Array, audio?: (part: Uint8Array) => void) => {
    let pos = 0;
    while (pos < bytes.length) {
      if (audioLeft) {
        const length = Math.min(audioLeft, bytes.length - pos);
        audio?.(bytes.subarray(pos, pos + length));
        audioLeft -= length;
        pos += length;
      } else if (!metadata) {
        const size = bytes[pos++] * 16;
        if (!size) {
          // A zero length means unchanged, not an empty StreamTitle.
          audioLeft = interval;
          onBlock(null);
        } else {
          metadata = new Uint8Array(size);
          filled = 0;
        }
      } else {
        const length = Math.min(metadata.length - filled, bytes.length - pos);
        metadata.set(bytes.subarray(pos, pos + length), filled);
        filled += length;
        pos += length;
        if (filled === metadata.length) {
          const text = decoder.decode(metadata);
          metadata = undefined;
          audioLeft = interval;
          onBlock(/StreamTitle='(.*?)';/i.exec(text)?.[1] ?? null);
        }
      }
    }
  };
}
