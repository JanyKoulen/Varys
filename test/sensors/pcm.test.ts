import { describe, expect, it } from "vitest";
import { createDownsampler, createResampler, pcm16ToChannels } from "../../src/sensors/pcm.js";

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

describe("pcm16ToChannels", () => {
  it("splits interleaved stereo into channels", () => {
    const [left, right] = pcm16ToChannels(Int16Array.from([32767, -32768, 0, 16384]), 2);
    expect([...(left ?? [])]).toEqual([1, 0]);
    expect(right?.[0]).toBe(-1);
    expect(right?.[1]).toBeCloseTo(0.5, 3);
  });
});

describe("createResampler", () => {
  const sine = (rate: number, frames: number, from = 0) =>
    Float32Array.from({ length: frames }, (_, i) =>
      Math.sin((2 * Math.PI * 220 * (from + i)) / rate),
    );

  it("turns pieces into the same stream as converting the whole at once", () => {
    const whole = createResampler(24_000, 48_000)(sine(24_000, 3600));
    const piecewise = createResampler(24_000, 48_000);
    const parts: number[] = [];
    // 150 ms pieces, as speech arrives on a phone.
    for (let from = 0; from < 3600; from += 3600 / 24) {
      parts.push(...piecewise(sine(24_000, 3600 / 24, from)));
    }
    expect(parts.length).toBe(whole.length);
    expect(Math.max(...parts.map((value, i) => Math.abs(value - (whole[i] ?? 0))))).toBeLessThan(
      1e-6,
    );
  });

  it("leaves no step in the wave where 16 kHz pieces meet at 48 kHz", () => {
    const resample = createResampler(16_000, 48_000);
    const output: number[] = [];
    for (let from = 0; from < 16_000; from += 2000)
      output.push(...resample(sine(16_000, 2000, from)));
    expect(Math.abs(output.length - 48_000)).toBeLessThanOrEqual(3);
    // A 220 Hz tone moves at most this much between two samples at 48 kHz.
    const steepest = (2 * Math.PI * 220) / 48_000;
    const jumps = output.slice(1).map((value, i) => Math.abs(value - (output[i] ?? 0)));
    expect(Math.max(...jumps)).toBeLessThan(steepest * 1.1);
  });

  it("handles 44.1 kHz output and passes equal rates through", () => {
    const resample = createResampler(24_000, 44_100);
    let total = 0;
    for (let i = 0; i < 100; i++) total += resample(new Float32Array(240)).length;
    expect(Math.abs(total - 44_100)).toBeLessThanOrEqual(1);
    expect([...createResampler(48_000, 48_000)(Float32Array.from([0.1, 0.2]))]).toEqual([
      Float32Array.from([0.1])[0],
      Float32Array.from([0.2])[0],
    ]);
  });
});
