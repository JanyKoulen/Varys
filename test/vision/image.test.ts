import { describe, expect, it } from "vitest";
import { decodeJpeg, encodeJpeg, fitWithin, resizeRgb } from "../../src/vision/image.js";
import { gradientImage, solidImage } from "./fixtures.js";

function meanAbsDiff(a: Uint8Array, b: Uint8Array): number {
  let total = 0;
  for (let i = 0; i < a.length; i++) total += Math.abs((a[i] as number) - (b[i] as number));
  return total / a.length;
}

describe("jpeg encode and decode", () => {
  it("round trips a synthetic image", () => {
    const source = gradientImage(64, 48);
    const decoded = decodeJpeg(encodeJpeg(source, 90));
    expect(decoded.width).toBe(64);
    expect(decoded.height).toBe(48);
    expect(decoded.data.length).toBe(64 * 48 * 3);
    expect(meanAbsDiff(decoded.data, source.data)).toBeLessThan(3);
  });

  it("rejects bytes that are not a JPEG", () => {
    expect(() => decodeJpeg(new Uint8Array([1, 2, 3, 4]))).toThrow();
  });

  it("refuses frames above the resolution limit", () => {
    const bytes = encodeJpeg(gradientImage(200, 200), 80);
    expect(() => decodeJpeg(bytes, { maxMegapixels: 0.01 })).toThrow(/maxResolutionInMP/);
  });
});

describe("resizeRgb", () => {
  it("keeps a solid colour unchanged", () => {
    const resized = resizeRgb(solidImage(97, 53, [10, 200, 30]), 31, 17);
    expect(resized.width).toBe(31);
    expect(resized.height).toBe(17);
    for (let i = 0; i < resized.data.length; i += 3) {
      expect([...resized.data.subarray(i, i + 3)]).toEqual([10, 200, 30]);
    }
  });

  it("averages when shrinking instead of sampling single pixels", () => {
    const stripes = solidImage(8, 2, [0, 0, 0]);
    for (let x = 0; x < 8; x += 2) stripes.data.set([255, 255, 255], x * 3);
    for (let x = 0; x < 8; x += 2) stripes.data.set([255, 255, 255], (8 + x) * 3);
    const resized = resizeRgb(stripes, 2, 1);
    for (const value of resized.data) expect(value).toBeGreaterThan(100);
    for (const value of resized.data) expect(value).toBeLessThan(155);
  });

  it("upscales a gradient smoothly", () => {
    const resized = resizeRgb(gradientImage(4, 4), 16, 16);
    const row = Array.from({ length: 16 }, (_, x) => resized.data[x * 3] as number);
    for (let x = 1; x < 16; x++) expect(row[x]).toBeGreaterThanOrEqual(row[x - 1] as number);
  });

  it("rejects invalid sizes", () => {
    expect(() => resizeRgb(solidImage(4, 4, [0, 0, 0]), 0, 4)).toThrow();
    expect(() => resizeRgb(solidImage(4, 4, [0, 0, 0]), 2.5, 4)).toThrow();
  });
});

describe("fitWithin", () => {
  it("scales down to the limiting side and keeps the aspect ratio", () => {
    expect(fitWithin(1920, 1080, 640, 640)).toEqual({ width: 640, height: 360 });
    expect(fitWithin(1080, 1920, 640, 640)).toEqual({ width: 360, height: 640 });
  });

  it("never upscales", () => {
    expect(fitWithin(320, 240, 640, 640)).toEqual({ width: 320, height: 240 });
  });
});
