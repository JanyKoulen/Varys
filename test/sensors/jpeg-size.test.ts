import jpeg from "jpeg-js";
import { describe, expect, it } from "vitest";
import { jpegSize } from "../../src/sensors/jpeg-size.js";

function encode(width: number, height: number): Uint8Array {
  const { data } = jpeg.encode({ width, height, data: new Uint8Array(width * height * 4) }, 70);
  return new Uint8Array(data);
}

describe("jpegSize", () => {
  it("reads portrait and landscape sizes", () => {
    expect(jpegSize(encode(36, 64))).toEqual({ width: 36, height: 64 });
    expect(jpegSize(encode(64, 36))).toEqual({ width: 64, height: 36 });
  });

  it("returns undefined for data that is not a JPEG or is cut short", () => {
    expect(jpegSize(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))).toBeUndefined();
    expect(jpegSize(encode(36, 64).subarray(0, 20))).toBeUndefined();
    expect(jpegSize(new Uint8Array(0))).toBeUndefined();
  });
});
