import * as z from "zod/mini";

// Binary WebSocket messages start with one byte naming their kind: a camera frame, a piece of
// plain audio from a device that streams it over the socket rather than in a WebRTC call, or a
// photo Varys asked for (see docs/devices.md). Browsers carry their audio in a call (see
// call-audio.ts).
export const KIND_FRAME = 1;
export const KIND_AUDIO = 2;
export const KIND_PHOTO = 3;

/** Microphone audio is handed to listeners (wake word, speech-to-text) as PCM16 at 16 kHz. */
export const MIC_SAMPLE_RATE = 16_000;
export const MAX_FRAME_BYTES = 1_000_000;
/** A second of 48 kHz audio: far more than one message needs. */
export const MAX_AUDIO_BYTES = 96_000;
/** A photo and its preview together: room for a phone's 12-megapixel picture. */
export const MAX_PHOTO_BYTES = 8_000_000;
/** Kind, photo id and the preview's length. */
const PHOTO_HEADER_BYTES = 9;

export type SensorBinaryMessage =
  | { kind: "frame"; jpeg: Uint8Array }
  | { kind: "audio"; samples: Int16Array }
  /** `preview` is a smaller copy to look at; empty when the device sent none. */
  | { kind: "photo"; photoId: number; photo: Uint8Array; preview: Uint8Array };

function isJpeg(bytes: Uint8Array, at = 1): boolean {
  return bytes[at] === 0xff && bytes[at + 1] === 0xd8 && bytes[at + 2] === 0xff;
}

function previewLength(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(5);
}

function isPhoto(bytes: Uint8Array): boolean {
  if (bytes.byteLength <= PHOTO_HEADER_BYTES) return false;
  if (bytes.byteLength > MAX_PHOTO_BYTES + PHOTO_HEADER_BYTES) return false;
  const preview = previewLength(bytes);
  if (preview > bytes.byteLength - PHOTO_HEADER_BYTES) return false;
  if (preview > 0 && !isJpeg(bytes, PHOTO_HEADER_BYTES)) return false;
  return isJpeg(bytes, PHOTO_HEADER_BYTES + preview);
}

function isSensorBinary(bytes: Uint8Array): boolean {
  if (bytes[0] === KIND_FRAME) return bytes.byteLength <= MAX_FRAME_BYTES + 1 && isJpeg(bytes);
  if (bytes[0] === KIND_AUDIO) {
    const length = bytes.byteLength - 1;
    return length > 0 && length % 2 === 0 && length <= MAX_AUDIO_BYTES;
  }
  if (bytes[0] === KIND_PHOTO) return isPhoto(bytes);
  return false;
}

function photoOf(bytes: Uint8Array): SensorBinaryMessage {
  const preview = previewLength(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    kind: "photo",
    photoId: view.getUint32(1),
    preview: bytes.slice(PHOTO_HEADER_BYTES, PHOTO_HEADER_BYTES + preview),
    photo: bytes.slice(PHOTO_HEADER_BYTES + preview),
  };
}

/** PCM16 little-endian samples, whatever the computer's own byte order. */
function samplesOf(bytes: Uint8Array): Int16Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = new Int16Array(bytes.byteLength / 2);
  for (let index = 0; index < samples.length; index++) {
    samples[index] = view.getInt16(index * 2, true);
  }
  return samples;
}

/** Validates and decodes a binary message from a sensor. */
/** Whether a binary message is of a kind this Varys doesn't know, which it skips. */
export function isUnknownBinary(bytes: Uint8Array): boolean {
  const kind = bytes[0];
  return kind !== undefined && kind !== KIND_FRAME && kind !== KIND_AUDIO && kind !== KIND_PHOTO;
}

export const sensorBinaryMessage = z.pipe(
  z.instanceof(Uint8Array).check(z.refine(isSensorBinary, "Not a frame, audio or photo message")),
  z.transform((bytes): SensorBinaryMessage => {
    if (bytes[0] === KIND_FRAME) return { kind: "frame", jpeg: bytes.slice(1) };
    if (bytes[0] === KIND_PHOTO) return photoOf(bytes);
    return { kind: "audio", samples: samplesOf(bytes.subarray(1)) };
  }),
);

export function encodeFrame(jpeg: Uint8Array): Uint8Array<ArrayBuffer> {
  const message = new Uint8Array(jpeg.byteLength + 1);
  message[0] = KIND_FRAME;
  message.set(jpeg, 1);
  return message;
}

/** A piece of audio for a device that streams it over the socket: PCM16 little-endian. */
export function encodeAudio(samples: Int16Array): Uint8Array<ArrayBuffer> {
  const message = new Uint8Array(samples.byteLength + 1);
  message[0] = KIND_AUDIO;
  const view = new DataView(message.buffer, 1);
  for (let index = 0; index < samples.length; index++) {
    view.setInt16(index * 2, samples[index] ?? 0, true);
  }
  return message;
}

/**
 * A photo Varys asked for with `take-photo`: the byte 3, the photo id and the preview's length
 * as 32-bit big-endian numbers, the preview (if any), then the photo. Both are JPEGs.
 */
export function encodePhoto(
  photoId: number,
  photo: Uint8Array,
  preview: Uint8Array = new Uint8Array(0),
): Uint8Array<ArrayBuffer> {
  const message = new Uint8Array(PHOTO_HEADER_BYTES + preview.byteLength + photo.byteLength);
  const view = new DataView(message.buffer);
  message[0] = KIND_PHOTO;
  view.setUint32(1, photoId);
  view.setUint32(5, preview.byteLength);
  message.set(preview, PHOTO_HEADER_BYTES);
  message.set(photo, PHOTO_HEADER_BYTES + preview.byteLength);
  return message;
}
