import { describe, expect, it } from "vitest";
import {
  encodeAudio,
  encodeFrame,
  KIND_AUDIO,
  KIND_FRAME,
  MAX_AUDIO_BYTES,
  MAX_FRAME_BYTES,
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
