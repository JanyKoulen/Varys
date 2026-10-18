import type { AudioChunk } from "../core/index.js";

/** Converts float samples in [-1, 1] to PCM16, clipping anything outside that range. */
export function floatToPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i] ?? 0));
    out[i] = value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff);
  }
  return out;
}

/** Reads little-endian PCM16 bytes. The byte length must be even. */
export function pcm16FromBytes(bytes: Uint8Array): Int16Array {
  if (bytes.byteLength % 2 !== 0) throw new RangeError("PCM16 data must have an even byte length");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Int16Array(bytes.byteLength / 2);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

/** Splits a mono byte stream into PCM16 chunks, carrying an odd trailing byte into the next one. */
export async function* pcm16Chunks(
  bytes: AsyncIterable<Uint8Array>,
  sampleRate: number,
): AsyncGenerator<AudioChunk> {
  let carry: Uint8Array | undefined;
  for await (const part of bytes) {
    let data = part;
    if (carry !== undefined) {
      data = new Uint8Array(carry.byteLength + part.byteLength);
      data.set(carry, 0);
      data.set(part, carry.byteLength);
      carry = undefined;
    }
    const even = data.byteLength - (data.byteLength % 2);
    if (even < data.byteLength) carry = data.slice(even);
    if (even > 0) {
      yield { samples: pcm16FromBytes(data.subarray(0, even)), sampleRate, channels: 1 };
    }
  }
}
