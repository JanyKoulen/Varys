import { describe, expect, it, vi } from "vitest";
import { createAsyncQueue } from "../../src/voice/async-queue.js";
import {
  applyGain,
  encodeWav,
  endWhenIdle,
  floatToPcm16,
  joinFloats,
  joinPcm16,
  levelDb,
  pcm16Chunks,
  pcm16FromBytes,
  pcm16ToBytes,
  pcm16ToFloat,
  rms,
} from "../../src/voice/audio.js";
import { collect } from "./helpers.js";

async function* fromArray(parts: Uint8Array[]): AsyncGenerator<Uint8Array> {
  yield* parts;
}

describe("audio helpers", () => {
  it("converts float samples to PCM16 and clips out-of-range values", () => {
    expect(Array.from(floatToPcm16(new Float32Array([0, 1, -1, 2, -2, 0.5])))).toEqual([
      0, 32767, -32768, 32767, -32768, 16384,
    ]);
  });

  it("reads little-endian PCM16 bytes", () => {
    expect(Array.from(pcm16FromBytes(new Uint8Array([0x01, 0x00, 0xff, 0xff])))).toEqual([1, -1]);
    expect(() => pcm16FromBytes(new Uint8Array(3))).toThrow(RangeError);
    expect(Array.from(pcm16ToBytes(Int16Array.of(1, -1, -32768)))).toEqual([
      1, 0, 255, 255, 0, 128,
    ]);
    const samples = Int16Array.of(0, 12_345, -12_345, 32_767);
    expect(pcm16FromBytes(pcm16ToBytes(samples))).toEqual(samples);
  });

  it("converts PCM16 to float samples", () => {
    expect(Array.from(pcm16ToFloat(new Int16Array([0, 16384, -32768])))).toEqual([0, 0.5, -1]);
  });

  it("applies gain and clips, and leaves the audio alone at unity", () => {
    const samples = new Float32Array([0.25, -0.5, 0.5]);
    expect(applyGain(samples, 1)).toBe(samples);
    expect(Array.from(applyGain(samples, 2))).toEqual([0.5, -1, 1]);
  });

  it("wraps PCM16 in a mono WAV header", () => {
    const wav = encodeWav(new Int16Array([1, -1]), 16_000);
    const view = new DataView(wav.buffer);
    const text = (offset: number) => String.fromCharCode(...wav.subarray(offset, offset + 4));
    expect([text(0), text(8), text(12), text(36)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
    expect(view.getUint32(4, true)).toBe(40);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(4);
    expect([view.getInt16(44, true), view.getInt16(46, true)]).toEqual([1, -1]);
  });

  it("re-joins samples split across chunk boundaries", async () => {
    const chunks = await collect(
      pcm16Chunks(
        fromArray([new Uint8Array([0x01]), new Uint8Array([0x00, 0x02, 0x00, 0x03])]),
        24_000,
      ),
    );
    expect(chunks.flatMap((chunk) => Array.from(chunk.samples))).toEqual([1, 2]);
    expect(chunks.every((chunk) => chunk.sampleRate === 24_000 && chunk.channels === 1)).toBe(true);
  });
});

describe("async queue", () => {
  it("delivers values pushed before and after the reader starts", async () => {
    const queue = createAsyncQueue<number>();
    queue.push(1);
    const reading = collect(queue);
    queue.push(2);
    queue.end();
    expect(await reading).toEqual([1, 2]);
  });

  it("delivers buffered values before the failure", async () => {
    const queue = createAsyncQueue<number>();
    const seen: number[] = [];
    queue.push(1);
    queue.fail(new Error("engine crashed"));
    await expect(
      (async () => {
        for await (const value of queue) seen.push(value);
      })(),
    ).rejects.toThrow("engine crashed");
    expect(seen).toEqual([1]);
  });
});

describe("endWhenIdle", () => {
  it("passes items through and ends with the source", async () => {
    const stalls: number[] = [];
    const items: number[] = [];
    for await (const item of endWhenIdle(
      (async function* () {
        yield 1;
        yield 2;
      })(),
      1000,
      () => stalls.push(1),
    )) {
      items.push(item);
    }
    expect(items).toEqual([1, 2]);
    expect(stalls).toEqual([]);
  });

  it("ends when nothing more arrives after the first item, and reports the stall", async () => {
    vi.useFakeTimers();
    try {
      let stalled = false;
      const items: number[] = [];
      const done = (async () => {
        for await (const item of endWhenIdle(
          (async function* () {
            yield 1;
            await new Promise(() => {});
          })(),
          3000,
          () => {
            stalled = true;
          },
        )) {
          items.push(item);
        }
      })();
      await vi.advanceTimersByTimeAsync(2999);
      expect(stalled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(items).toEqual([1]);
      expect(stalled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits as long as it takes for the first item", async () => {
    vi.useFakeTimers();
    try {
      const done = (async () => {
        const items: number[] = [];
        for await (const item of endWhenIdle(
          (async function* () {
            await new Promise((resolve) => setTimeout(resolve, 10_000));
            yield 1;
          })(),
          3000,
          () => {},
        )) {
          items.push(item);
        }
        return items;
      })();
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(done).resolves.toEqual([1]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("joining and measuring audio", () => {
  it("joins pieces in order", () => {
    expect(joinPcm16([Int16Array.of(1, 2), new Int16Array(0), Int16Array.of(3)])).toEqual(
      Int16Array.of(1, 2, 3),
    );
    expect(joinFloats([Float32Array.of(0.5), Float32Array.of(-0.5)])).toEqual(
      Float32Array.of(0.5, -0.5),
    );
    expect(joinPcm16([])).toEqual(new Int16Array(0));
  });

  it("measures loudness, with silence and nothing at -96 dB", () => {
    expect(rms(new Int16Array(0))).toBe(0);
    expect(rms(new Int16Array(8).fill(-0x8000))).toBe(1);
    expect(levelDb(new Int16Array(8))).toBe(-96);
    expect(levelDb(new Int16Array(0))).toBe(-96);
    expect(levelDb(new Int16Array(8).fill(0x4000))).toBeCloseTo(-6.02, 2);
  });
});
