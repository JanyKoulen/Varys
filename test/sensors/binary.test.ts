import { describe, expect, it } from "vitest";
import {
  encodeFrame,
  KIND_FRAME,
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
    expect(parsed.kind).toBe("frame");
    expect([...parsed.jpeg]).toEqual([...jpeg]);
  });

  it.each([
    ["an empty message", new Uint8Array(0)],
    ["an unknown kind", Uint8Array.from([9, 1, 2])],
    ["a frame that is not a JPEG", Uint8Array.from([KIND_FRAME, 0x89, 0x50, 0x4e, 0x47])],
    ["an oversized frame", encodeFrame(fakeJpeg(MAX_FRAME_BYTES + 1))],
    ["audio, which travels over the call now", Uint8Array.from([2, 1, 2])],
    ["a string", "hello"],
  ])("reject %s", (_, message) => {
    expect(sensorBinaryMessage.safeParse(message).success).toBe(false);
  });
});
