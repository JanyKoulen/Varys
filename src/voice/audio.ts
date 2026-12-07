import type { AudioChunk } from "../core/providers.js";

/** Converts float samples in [-1, 1] to PCM16, clipping anything outside that range. */
export function floatToPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i] ?? 0));
    out[i] = value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff);
  }
  return out;
}

export function pcm16ToFloat(samples: Int16Array): Float32Array {
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = (samples[i] ?? 0) / 0x8000;
  return out;
}

/** Pieces of PCM16 audio, one after another, as one. */
export function joinPcm16(pieces: readonly Int16Array[]): Int16Array {
  const joined = new Int16Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
  let offset = 0;
  for (const piece of pieces) {
    joined.set(piece, offset);
    offset += piece.length;
  }
  return joined;
}

/** Pieces of float audio, one after another, as one. */
export function joinFloats(pieces: readonly Float32Array[]): Float32Array {
  const joined = new Float32Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
  let offset = 0;
  for (const piece of pieces) {
    joined.set(piece, offset);
    offset += piece.length;
  }
  return joined;
}

/** Root-mean-square of PCM16 samples, from 0 (silence) to about 1 (full scale); 0 for none. */
export function rms(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) {
    const value = sample / 0x8000;
    sum += value * value;
  }
  return Math.sqrt(sum / samples.length);
}

/** Loudness of PCM16 samples in dB below full scale: 0 is the loudest, -96 silence. */
export function levelDb(samples: Int16Array): number {
  return rmsDb(rms(samples));
}

/** A root-mean-square level, as `rms` gives it, in dB below full scale. */
export function rmsDb(level: number): number {
  return level <= 0 ? -96 : Math.max(-96, 20 * Math.log10(level));
}

/** Multiplies samples and clips to [-1, 1]. A gain of 1 returns the same array. */
export function applyGain(samples: Float32Array, gain: number): Float32Array {
  if (gain === 1) return samples;
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const value = (samples[i] ?? 0) * gain;
    out[i] = Math.max(-1, Math.min(1, value));
  }
  return out;
}

/** Wraps mono PCM16 samples in a WAV container. */
export function encodeWav(samples: Int16Array, sampleRate: number): Uint8Array<ArrayBuffer> {
  const dataBytes = samples.length * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i] ?? 0, true);
  return bytes;
}

/** Reads little-endian PCM16 bytes. The byte length must be even. */
export function pcm16FromBytes(bytes: Uint8Array): Int16Array {
  if (bytes.byteLength % 2 !== 0) throw new RangeError("PCM16 data must have an even byte length");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Int16Array(bytes.byteLength / 2);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

/** Writes PCM16 samples as little-endian bytes, as WAV files and most audio APIs take them. */
export function pcm16ToBytes(samples: Int16Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i] ?? 0, true);
  return bytes;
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

/** Speech that stopped arriving before it was all there; the caller can say it another way. */
export class SpeechStalled extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpeechStalled";
  }
}

/**
 * Ends `source` once no item has arrived for `idleMs` after the first, and calls `onStall` so
 * the caller can drop what it was waiting on. A download that stays open after its audio
 * would otherwise keep the speaker busy. With `firstMs`, waiting that long for the first item
 * stalls too.
 */
export async function* endWhenIdle<T>(
  source: AsyncIterable<T>,
  idleMs: number,
  onStall: () => void,
  firstMs?: number,
): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  let started = false;
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = started ? idleMs : firstMs;
    const stalled = new Promise<"stalled">((resolve) => {
      if (wait !== undefined) timer = setTimeout(() => resolve("stalled"), wait);
    });
    const next = await Promise.race([iterator.next(), stalled]).finally(() => clearTimeout(timer));
    if (next === "stalled") {
      onStall();
      return;
    }
    if (next.done === true) return;
    started = true;
    yield next.value;
  }
}
