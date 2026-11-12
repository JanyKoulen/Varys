import { describe, expect, it } from "vitest";
import {
  encodeAudio,
  encodeFrame,
  encodePhoto,
  KIND_AUDIO,
  KIND_FRAME,
  KIND_PHOTO,
  MAX_AUDIO_BYTES,
  MAX_FRAME_BYTES,
  MAX_PHOTO_BYTES,
  sensorBinaryMessage,
} from "../../src/sensors/binary.js";
import { fakeJpeg } from "./fixtures.js";

describe("sensor binary messages", () => {
  it("round-trip frames", () => {
    const jpeg = fakeJpeg();
    expect(sensorBinaryMessage.parse(encodeFrame(jpeg))).toEqual({ kind: "frame", jpeg });
  });

  it("decode from Node buffers at any offset", () => {
    const jpeg = fakeJpeg();
    const message = encodeFrame(jpeg);
    const pool = Buffer.alloc(message.length + 10);
    pool.set(message, 3);
    const slice = pool.subarray(3, 3 + message.length);
    const parsed = sensorBinaryMessage.parse(slice);
    if (parsed.kind !== "frame") throw new Error("Expected a frame");
    expect([...parsed.jpeg]).toEqual([...jpeg]);
  });

  it("round-trip plain audio as little-endian PCM16", () => {
    const samples = Int16Array.from([0, 1, -1, 32767, -32768]);
    const message = encodeAudio(samples);
    expect([...message.subarray(0, 5)]).toEqual([KIND_AUDIO, 0, 0, 1, 0]);
    expect(sensorBinaryMessage.parse(message)).toEqual({ kind: "audio", samples });
    // From a Node buffer at an odd offset, as the socket may hand it over.
    const pool = Buffer.alloc(message.length + 1);
    pool.set(message, 1);
    expect(sensorBinaryMessage.parse(pool.subarray(1))).toEqual({ kind: "audio", samples });
  });

  it("round-trip a photo with its preview, and one without", () => {
    const photo = fakeJpeg(5000);
    const preview = fakeJpeg(50);
    const message = encodePhoto(0xfffffffe, photo, preview);
    expect([...message.subarray(0, 9)]).toEqual([KIND_PHOTO, 255, 255, 255, 254, 0, 0, 0, 50]);
    expect(sensorBinaryMessage.parse(message)).toEqual({
      kind: "photo",
      photoId: 0xfffffffe,
      photo,
      preview,
    });
    // From a Node buffer at an odd offset, as the socket may hand it over.
    const pool = Buffer.alloc(message.length + 1);
    pool.set(message, 1);
    expect(sensorBinaryMessage.parse(pool.subarray(1))).toMatchObject({ photoId: 0xfffffffe });
    expect(sensorBinaryMessage.parse(encodePhoto(7, photo))).toEqual({
      kind: "photo",
      photoId: 7,
      photo,
      preview: new Uint8Array(0),
    });
  });

  /** A photo message whose preview length says `length`, whatever follows. */
  function withPreviewLength(message: Uint8Array, length: number) {
    new DataView(message.buffer, message.byteOffset).setUint32(5, length);
    return message;
  }

  it.each([
    ["a photo that is not a JPEG", encodePhoto(1, Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))],
    ["a photo with no picture after its preview", encodePhoto(1, new Uint8Array(0), fakeJpeg())],
    ["a photo whose preview is not a JPEG", encodePhoto(1, fakeJpeg(), Uint8Array.from([1, 2, 3]))],
    ["a photo whose preview runs past its end", withPreviewLength(encodePhoto(1, fakeJpeg()), 999)],
    ["an oversized photo", encodePhoto(1, fakeJpeg(MAX_PHOTO_BYTES + 1))],
    ["a photo with only a header", Uint8Array.from([KIND_PHOTO, 0, 0, 0, 1, 0, 0, 0, 0])],
  ])("reject %s", (_, message) => {
    expect(sensorBinaryMessage.safeParse(message).success).toBe(false);
  });

  it.each([
    ["an empty message", new Uint8Array(0)],
    ["an unknown kind", Uint8Array.from([9, 1, 2])],
    ["a frame that is not a JPEG", Uint8Array.from([KIND_FRAME, 0x89, 0x50, 0x4e, 0x47])],
    ["an oversized frame", encodeFrame(fakeJpeg(MAX_FRAME_BYTES + 1))],
    ["audio with half a sample", Uint8Array.from([KIND_AUDIO, 1, 2, 3])],
    ["audio with nothing in it", Uint8Array.from([KIND_AUDIO])],
    ["more than a second of audio", new Uint8Array(MAX_AUDIO_BYTES + 3).fill(KIND_AUDIO, 0, 1)],
    ["a string", "hello"],
  ])("reject %s", (_, message) => {
    expect(sensorBinaryMessage.safeParse(message).success).toBe(false);
  });
});
