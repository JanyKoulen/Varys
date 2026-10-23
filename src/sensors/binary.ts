import * as z from "zod/mini";

// Binary WebSocket messages start with one byte naming their kind. Audio travels over the
// device's call instead (see call-audio.ts).
export const KIND_FRAME = 1;

/** Microphone audio is handed to listeners (wake word, speech-to-text) as PCM16 at 16 kHz. */
export const MIC_SAMPLE_RATE = 16_000;
export const MAX_FRAME_BYTES = 1_000_000;

export type SensorBinaryMessage = { kind: "frame"; jpeg: Uint8Array };

function isJpeg(bytes: Uint8Array): boolean {
  return bytes[1] === 0xff && bytes[2] === 0xd8 && bytes[3] === 0xff;
}

function isSensorBinary(bytes: Uint8Array): boolean {
  return bytes[0] === KIND_FRAME && bytes.byteLength <= MAX_FRAME_BYTES + 1 && isJpeg(bytes);
}

/** Validates and decodes a binary message from a sensor page. */
export const sensorBinaryMessage = z.pipe(
  z.instanceof(Uint8Array).check(z.refine(isSensorBinary, "Not a frame message")),
  z.transform((bytes): SensorBinaryMessage => ({ kind: "frame", jpeg: bytes.slice(1) })),
);

export function encodeFrame(jpeg: Uint8Array): Uint8Array<ArrayBuffer> {
  const message = new Uint8Array(jpeg.byteLength + 1);
  message[0] = KIND_FRAME;
  message.set(jpeg, 1);
  return message;
}
