// Pictures one after the other, as an MJPEG stream, ffmpeg or a camera program sends them.

const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;
/** Bytes kept while waiting for a picture's end; past this the stream isn't pictures. */
export const MAX_PICTURE_BYTES = 8_000_000;

/**
 * Cuts a stream of JPEG pictures, such as an MJPEG stream or ffmpeg's output, into whole
 * pictures. It follows each picture's own structure rather than looking for an end marker, so
 * a small picture inside a picture (a camera's thumbnail) doesn't end it early. Bytes between
 * pictures, such as an MJPEG stream's part headers, are skipped.
 */
export function createJpegSplitter(
  onPicture: (jpeg: Uint8Array) => void,
): (chunk: Uint8Array) => void {
  // What came and isn't read yet, at the start of `store`, which grows to fit and is reused, so a
  // large picture coming in many chunks isn't copied whole again for each of them.
  let store = new Uint8Array(64 * 1024);
  let buffer = store.subarray(0, 0);
  /** Keeps `buffer` from `from` on, moved to the start of the store. */
  const keepFrom = (from: number) => {
    const length = buffer.length - from;
    store.copyWithin(0, from, buffer.length);
    buffer = store.subarray(0, length);
  };
  const append = (chunk: Uint8Array) => {
    const length = buffer.length + chunk.length;
    if (length > store.length) {
      const bigger = new Uint8Array(Math.max(length, store.length * 2));
      bigger.set(buffer);
      store = bigger;
    }
    store.set(chunk, buffer.length);
    buffer = store.subarray(0, length);
  };
  // Where the picture being read starts in `buffer`, and how far it has been read.
  let start = -1;
  let at = 0;
  let inScan = false;

  const findStart = (from: number): number => {
    for (
      let index = buffer.indexOf(0xff, from);
      index >= 0;
      index = buffer.indexOf(0xff, index + 1)
    ) {
      if (index + 1 >= buffer.length) return -1;
      if (buffer[index + 1] === SOI) return index;
    }
    return -1;
  };

  const drop = (upTo: number) => {
    keepFrom(upTo);
    start = -1;
    at = 0;
    inScan = false;
  };

  return (chunk) => {
    append(chunk);
    for (;;) {
      if (start < 0) {
        start = findStart(0);
        if (start < 0) {
          // Keep a last 0xff: it may be the first half of the next picture's start.
          keepFrom(Math.max(0, buffer.length - 1));
          return;
        }
        at = start + 2;
        inScan = false;
      }
      let ended = -1;
      let broken = false;
      while (at + 1 < buffer.length) {
        if (inScan) {
          // Inside the compressed data a marker is 0xff followed by anything but 0 (a stuffed
          // byte) or a restart marker.
          if (buffer[at] !== 0xff) {
            // Most of a picture is its compressed data: the next marker is found natively rather
            // than byte by byte, which a 30-frames-a-second camera would feel.
            const next = buffer.indexOf(0xff, at + 1);
            at = next < 0 ? buffer.length : next;
            continue;
          }
          const next = buffer[at + 1] ?? 0;
          if (next === 0 || (next >= 0xd0 && next <= 0xd7) || next === 0xff) {
            at += next === 0xff ? 1 : 2;
            continue;
          }
          inScan = false;
        }
        if (buffer[at] !== 0xff) {
          broken = true;
          break;
        }
        const marker = buffer[at + 1] ?? 0;
        if (marker === 0xff) {
          at += 1;
          continue;
        }
        if (marker === EOI) {
          ended = at + 2;
          break;
        }
        if (marker === SOI) {
          broken = true;
          break;
        }
        if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
          at += 2;
          continue;
        }
        if (at + 3 >= buffer.length) break;
        const length = ((buffer[at + 2] ?? 0) << 8) | (buffer[at + 3] ?? 0);
        if (length < 2) {
          broken = true;
          break;
        }
        if (at + 2 + length > buffer.length) break;
        at += 2 + length;
        if (marker === SOS) inScan = true;
      }
      if (ended >= 0) {
        onPicture(buffer.slice(start, ended));
        drop(ended);
        continue;
      }
      if (broken) {
        // Not a picture after all: look for the next one after this start.
        const next = findStart(start + 2);
        drop(next < 0 ? Math.max(0, buffer.length - 1) : next);
        continue;
      }
      if (buffer.length - start > MAX_PICTURE_BYTES) drop(buffer.length);
      return;
    }
  };
}

/**
 * What has ffmpeg write a camera's pictures as such a stream: without sound, as often as asked,
 * and no wider than `widest`.
 */
export function ffmpegPictureOutput(framesPerSecond: number, widest: number): string[] {
  return [
    "-an",
    "-vf",
    `fps=${framesPerSecond},scale='min(${widest},iw)':-2`,
    "-f",
    "image2pipe",
    "-c:v",
    "mjpeg",
    "-q:v",
    "5",
    "-",
  ];
}

/** Whether the bytes start as a JPEG picture does. */
export function isJpeg(bytes: Uint8Array): boolean {
  return bytes[0] === 0xff && bytes[1] === SOI;
}
