import * as z from "zod/mini";

// Binary WebSocket messages start with one byte naming their kind. PCM samples are signed
// 16-bit little-endian.
export const KIND_FRAME = 1;
export const KIND_AUDIO = 2;
export const KIND_PLAYBACK = 3;

export const MIC_SAMPLE_RATE = 16_000;
export const MAX_FRAME_BYTES = 1_000_000;
/** One second of microphone audio per message at most. */
export const MAX_AUDIO_SAMPLES = MIC_SAMPLE_RATE;
/** Two seconds of 48 kHz stereo playback per message at most. */
export const MAX_PLAYBACK_SAMPLES = 2 * 48_000 * 2;
const PLAYBACK_HEADER = 10;

export type SensorBinaryMessage =
  | { kind: "frame"; jpeg: Uint8Array }
  | { kind: "audio"; samples: Int16Array };

export interface PlaybackChunk {
  streamId: number;
  sampleRate: number;
  channels: number;
  samples: Int16Array;
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function readSamples(bytes: Uint8Array, offset: number): Int16Array {
  const data = view(bytes);
  const samples = new Int16Array((bytes.byteLength - offset) / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = data.getInt16(offset + i * 2, true);
  return samples;
}

function writeSamples(target: Uint8Array, offset: number, samples: Int16Array): void {
  const data = view(target);
  for (let i = 0; i < samples.length; i++) data.setInt16(offset + i * 2, samples[i] ?? 0, true);
}

function isJpeg(bytes: Uint8Array): boolean {
  return bytes[1] === 0xff && bytes[2] === 0xd8 && bytes[3] === 0xff;
}

function isSensorBinary(bytes: Uint8Array): boolean {
  if (bytes[0] === KIND_FRAME) return bytes.byteLength <= MAX_FRAME_BYTES + 1 && isJpeg(bytes);
  if (bytes[0] === KIND_AUDIO) {
    const length = bytes.byteLength - 1;
    return length > 0 && length % 2 === 0 && length / 2 <= MAX_AUDIO_SAMPLES;
  }
  return false;
}

/** Validates and decodes a binary message from a sensor page. */
export const sensorBinaryMessage = z.pipe(
  z.instanceof(Uint8Array).check(z.refine(isSensorBinary, "Not a frame or audio message")),
  z.transform(
    (bytes): SensorBinaryMessage =>
      bytes[0] === KIND_FRAME
        ? { kind: "frame", jpeg: bytes.slice(1) }
        : { kind: "audio", samples: readSamples(bytes, 1) },
  ),
);

export function encodeFrame(jpeg: Uint8Array): Uint8Array<ArrayBuffer> {
  const message = new Uint8Array(jpeg.byteLength + 1);
  message[0] = KIND_FRAME;
  message.set(jpeg, 1);
  return message;
}

export function encodeAudio(samples: Int16Array): Uint8Array<ArrayBuffer> {
  const message = new Uint8Array(samples.length * 2 + 1);
  message[0] = KIND_AUDIO;
  writeSamples(message, 1, samples);
  return message;
}

function isPlayback(bytes: Uint8Array): boolean {
  if (bytes[0] !== KIND_PLAYBACK || bytes.byteLength <= PLAYBACK_HEADER) return false;
  const data = view(bytes);
  const sampleRate = data.getUint32(5, true);
  const channels = data.getUint8(9);
  const length = bytes.byteLength - PLAYBACK_HEADER;
  const samples = length / 2;
  return (
    sampleRate >= 8000 &&
    sampleRate <= 96_000 &&
    (channels === 1 || channels === 2) &&
    length % 2 === 0 &&
    samples % channels === 0 &&
    samples <= MAX_PLAYBACK_SAMPLES
  );
}

/** Validates and decodes a playback chunk sent from the server to a sensor page. */
export const playbackMessage = z.pipe(
  z.instanceof(Uint8Array).check(z.refine(isPlayback, "Not a playback message")),
  z.transform((bytes): PlaybackChunk => {
    const data = view(bytes);
    return {
      streamId: data.getUint32(1, true),
      sampleRate: data.getUint32(5, true),
      channels: data.getUint8(9),
      samples: readSamples(bytes, PLAYBACK_HEADER),
    };
  }),
);

export function encodePlayback(chunk: PlaybackChunk): Uint8Array<ArrayBuffer> {
  const message = new Uint8Array(PLAYBACK_HEADER + chunk.samples.length * 2);
  const data = view(message);
  data.setUint8(0, KIND_PLAYBACK);
  data.setUint32(1, chunk.streamId, true);
  data.setUint32(5, chunk.sampleRate, true);
  data.setUint8(9, chunk.channels);
  writeSamples(message, PLAYBACK_HEADER, chunk.samples);
  return message;
}
