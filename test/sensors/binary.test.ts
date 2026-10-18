import { describe, expect, it } from "vitest";
import {
  encodeAudio,
  encodeFrame,
  encodePlayback,
  KIND_AUDIO,
  KIND_FRAME,
  MAX_AUDIO_SAMPLES,
  MAX_FRAME_BYTES,
  playbackMessage,
  sensorBinaryMessage,
} from "../../src/sensors/binary.js";
import { fakeJpeg } from "./fixtures.js";

describe("sensor binary messages", () => {
  it("round-trip frames", () => {
    const jpeg = fakeJpeg();
    expect(sensorBinaryMessage.parse(encodeFrame(jpeg))).toEqual({ kind: "frame", jpeg });
  });

  it("round-trip audio, including negative samples", () => {
    const samples = Int16Array.from([0, 1, -1, 32767, -32768]);
    expect(sensorBinaryMessage.parse(encodeAudio(samples))).toEqual({ kind: "audio", samples });
  });

  it("decode from Node buffers at any offset", () => {
    const pool = Buffer.alloc(100);
    const message = encodeAudio(Int16Array.from([5, -5]));
    pool.set(message, 3);
    const slice = pool.subarray(3, 3 + message.length);
    expect(sensorBinaryMessage.parse(slice)).toEqual({
      kind: "audio",
      samples: Int16Array.from([5, -5]),
    });
  });

  it.each([
    ["an empty message", new Uint8Array(0)],
    ["an unknown kind", Uint8Array.from([9, 1, 2])],
    ["a frame that is not a JPEG", Uint8Array.from([KIND_FRAME, 0x89, 0x50, 0x4e, 0x47])],
    ["an oversized frame", encodeFrame(fakeJpeg(MAX_FRAME_BYTES + 1))],
    ["audio with an odd byte count", Uint8Array.from([KIND_AUDIO, 1, 2, 3])],
    ["empty audio", Uint8Array.from([KIND_AUDIO])],
    ["more than a second of audio", encodeAudio(new Int16Array(MAX_AUDIO_SAMPLES + 1))],
    ["a string", "hello"],
  ])("reject %s", (_, message) => {
    expect(sensorBinaryMessage.safeParse(message).success).toBe(false);
  });
});

describe("playback messages", () => {
  it("round-trip chunks with their stream and format", () => {
    const chunk = {
      streamId: 42,
      sampleRate: 24_000,
      channels: 2,
      samples: Int16Array.from([1, -1, 2, -2]),
    };
    expect(playbackMessage.parse(encodePlayback(chunk))).toEqual(chunk);
  });

  it.each([
    { streamId: 1, sampleRate: 4000, channels: 1, samples: new Int16Array(4) },
    { streamId: 1, sampleRate: 24_000, channels: 3, samples: new Int16Array(6) },
    { streamId: 1, sampleRate: 24_000, channels: 2, samples: new Int16Array(3) },
    { streamId: 1, sampleRate: 24_000, channels: 1, samples: new Int16Array(0) },
  ])("reject invalid chunk %#", (chunk) => {
    expect(playbackMessage.safeParse(encodePlayback(chunk)).success).toBe(false);
  });
});
