import * as z from "zod/mini";

// Binary WebSocket messages start with one byte naming their kind: a camera frame, or a piece of
// plain audio from a device that streams it over the socket rather than in a WebRTC call (see
// docs/devices.md). Browsers carry their audio in a call (see call-audio.ts).
export const KIND_FRAME = 1;
export const KIND_AUDIO = 2;

/** Microphone audio is handed to listeners (wake word, speech-to-text) as PCM16 at 16 kHz. */
export const MIC_SAMPLE_RATE = 16_000;
export const MAX_FRAME_BYTES = 1_000_000;
/** A second of 48 kHz audio: far more than one message needs. */
export const MAX_AUDIO_BYTES = 96_000;

export type SensorBinaryMessage =
  | { kind: "frame"; jpeg: Uint8Array }
  | { kind: "audio"; samples: Int16Array };

function isJpeg(bytes: Uint8Array): boolean {
  return bytes[1] === 0xff && bytes[2] === 0xd8 && bytes[3] === 0xff;
}

function isSensorBinary(bytes: Uint8Array): boolean {
  if (bytes[0] === KIND_FRAME) return bytes.byteLength <= MAX_FRAME_BYTES + 1 && isJpeg(bytes);
  if (bytes[0] === KIND_AUDIO) {
    const length = bytes.byteLength - 1;
    return length > 0 && length % 2 === 0 && length <= MAX_AUDIO_BYTES;
  }
  return false;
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
export const sensorBinaryMessage = z.pipe(
  z.instanceof(Uint8Array).check(z.refine(isSensorBinary, "Not a frame or audio message")),
  z.transform(
    (bytes): SensorBinaryMessage =>
      bytes[0] === KIND_FRAME
        ? { kind: "frame", jpeg: bytes.slice(1) }
        : { kind: "audio", samples: samplesOf(bytes.subarray(1)) },
  ),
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
