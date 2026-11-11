import { describe, expect, it } from "vitest";
import { createFft } from "../../src/sensors/fft.js";

function slowTransform(real: number[], imaginary: number[]) {
  const size = real.length;
  return real.map((_, k) => {
    let re = 0;
    let im = 0;
    for (let n = 0; n < size; n++) {
      const angle = (-2 * Math.PI * k * n) / size;
      re += (real[n] ?? 0) * Math.cos(angle) - (imaginary[n] ?? 0) * Math.sin(angle);
      im += (real[n] ?? 0) * Math.sin(angle) + (imaginary[n] ?? 0) * Math.cos(angle);
    }
    return [re, im] as const;
  });
}

describe("the Fourier transform", () => {
  it("matches the transform worked out the slow way", () => {
    const real = Array.from({ length: 16 }, (_, n) => Math.sin(n * 0.7) + (n % 3));
    const imaginary = Array.from({ length: 16 }, (_, n) => Math.cos(n * 1.3) * 0.5);
    const expected = slowTransform(real, imaginary);
    const re = Float64Array.from(real);
    const im = Float64Array.from(imaginary);
    createFft(16).forward(re, im);
    expected.forEach(([wantRe, wantIm], k) => {
      expect(re[k]).toBeCloseTo(wantRe, 9);
      expect(im[k]).toBeCloseTo(wantIm, 9);
    });
  });

  it("gives back what went in, forward and back", () => {
    const fft = createFft(1024);
    const original = Float64Array.from({ length: 1024 }, (_, n) => Math.sin(n / 7) * (n % 5));
    const re = original.slice();
    const im = new Float64Array(1024);
    fft.forward(re, im);
    fft.inverse(re, im);
    original.forEach((value, n) => {
      expect(re[n]).toBeCloseTo(value, 9);
      expect(im[n]).toBeCloseTo(0, 9);
    });
  });

  it("only takes powers of two", () => {
    expect(() => createFft(960)).toThrow(RangeError);
  });
});
