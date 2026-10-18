import { describe, expect, it } from "vitest";
import { createDownsampler, pcm16ToFloat } from "../../src/sensors/resample.js";

describe("createDownsampler", () => {
  it("produces a third of the samples from 48 kHz, across chunk boundaries", () => {
    const downsample = createDownsampler(48_000, 16_000);
    let total = 0;
    for (let i = 0; i < 10; i++) total += downsample(new Float32Array(128)).length;
    expect(total).toBe(Math.floor(1280 / 3));
  });

  it("handles rates that are not a whole multiple", () => {
    const downsample = createDownsampler(44_100, 16_000);
    let total = 0;
    for (let i = 0; i < 100; i++) total += downsample(new Float32Array(441)).length;
    expect(Math.abs(total - 16_000)).toBeLessThanOrEqual(1);
  });

  it("keeps levels and clips out-of-range input", () => {
    const downsample = createDownsampler(32_000, 16_000);
    expect([...downsample(Float32Array.from([0.5, 0.5, -1, -1, 2, 2]))]).toEqual([
      Math.round(0.5 * 0x7fff),
      -0x8000,
      0x7fff,
    ]);
  });

  it("refuses to upsample", () => {
    expect(() => createDownsampler(8000, 16_000)).toThrow();
  });
});

describe("pcm16ToFloat", () => {
  it("splits interleaved stereo into channels", () => {
    const [left, right] = pcm16ToFloat(Int16Array.from([32767, -32768, 0, 16384]), 2);
    expect([...(left ?? [])]).toEqual([1, 0]);
    expect(right?.[0]).toBe(-1);
    expect(right?.[1]).toBeCloseTo(0.5, 3);
  });
});
