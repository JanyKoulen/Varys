import jpeg from "jpeg-js";
import type { JpegBytes } from "../core/providers.js";
import { MAX_DECODE_MEGAPIXELS } from "../sensors/jpeg-size.js";

/** Packed 8-bit RGB pixels, row by row. */
export interface RgbImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface DecodeLimits {
  maxMegapixels?: number;
  maxMemoryMb?: number;
}

// Frames can come from a paired phone, so cap what a single frame may cost to decode.
const defaultLimits = {
  maxMegapixels: MAX_DECODE_MEGAPIXELS,
  maxMemoryMb: 256,
} satisfies Required<DecodeLimits>;

export function decodeJpeg(bytes: JpegBytes, limits: DecodeLimits = {}): RgbImage {
  const { width, height, data } = jpeg.decode(bytes, {
    useTArray: true,
    formatAsRGBA: false,
    maxResolutionInMP: limits.maxMegapixels ?? defaultLimits.maxMegapixels,
    maxMemoryUsageInMB: limits.maxMemoryMb ?? defaultLimits.maxMemoryMb,
  });
  if (width <= 0 || height <= 0 || data.length !== width * height * 3) {
    throw new Error("Decoded JPEG has unexpected dimensions");
  }
  return { width, height, data };
}

export function encodeJpeg(image: RgbImage, quality: number): Uint8Array {
  const pixels = image.width * image.height;
  const rgba = new Uint8Array(pixels * 4);
  for (let i = 0; i < pixels; i++) {
    rgba[i * 4] = image.data[i * 3] as number;
    rgba[i * 4 + 1] = image.data[i * 3 + 1] as number;
    rgba[i * 4 + 2] = image.data[i * 3 + 2] as number;
    rgba[i * 4 + 3] = 255;
  }
  const { data } = jpeg.encode({ width: image.width, height: image.height, data: rgba }, quality);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** A picture made smaller, and its size. */
export interface Shrunk {
  jpeg: Uint8Array;
  width: number;
  height: number;
}

/**
 * Re-encodes a frame no larger than `maxSize` on its longest side. Re-encoding also drops any
 * metadata the camera may have embedded.
 */
export function downscaleJpeg(frame: JpegBytes, maxSize: number, quality: number): Shrunk {
  const image = decodeJpeg(frame);
  const size = fitWithin(image.width, image.height, maxSize, maxSize);
  const resized = resizeRgb(image, size.width, size.height);
  return { jpeg: encodeJpeg(resized, quality), ...size };
}

/** Largest size with the same aspect ratio that fits in the box, never upscaling. */
export function fitWithin(
  width: number,
  height: number,
  maxWidth: number,
  maxHeight: number,
): { width: number; height: number } {
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

interface FilterTaps {
  start: Int32Array;
  count: Int32Array;
  weights: Float32Array;
  stride: number;
}

// Triangle (bilinear) filter widened by the scale factor when shrinking, so
// downscaled frames average over the source pixels instead of aliasing.
function filterTaps(inSize: number, outSize: number): FilterTaps {
  const scale = inSize / outSize;
  const filterScale = Math.max(1, scale);
  const support = filterScale;
  const stride = Math.ceil(support) * 2 + 1;
  const start = new Int32Array(outSize);
  const count = new Int32Array(outSize);
  const weights = new Float32Array(outSize * stride);
  for (let i = 0; i < outSize; i++) {
    const center = (i + 0.5) * scale;
    const lo = Math.max(0, Math.floor(center - support));
    const hi = Math.min(inSize, Math.ceil(center + support));
    let total = 0;
    let n = 0;
    for (let j = lo; j < hi && n < stride; j++, n++) {
      const w = Math.max(0, 1 - Math.abs((j + 0.5 - center) / filterScale));
      weights[i * stride + n] = w;
      total += w;
    }
    for (let k = 0; k < n; k++) {
      weights[i * stride + k] = (weights[i * stride + k] as number) / (total || 1);
    }
    start[i] = lo;
    count[i] = n;
  }
  return { start, count, weights, stride };
}

export function resizeRgb(image: RgbImage, width: number, height: number): RgbImage {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error(`Invalid target size ${width}x${height}`);
  }
  if (width === image.width && height === image.height) {
    return { width, height, data: image.data.slice() };
  }
  const src = image.data;
  const horizontal = filterTaps(image.width, width);
  const vertical = filterTaps(image.height, height);

  const rows = new Float32Array(image.height * width * 3);
  for (let y = 0; y < image.height; y++) {
    const rowIn = y * image.width * 3;
    const rowOut = y * width * 3;
    for (let x = 0; x < width; x++) {
      const first = horizontal.start[x] as number;
      const taps = horizontal.count[x] as number;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = 0; k < taps; k++) {
        const w = horizontal.weights[x * horizontal.stride + k] as number;
        const p = rowIn + (first + k) * 3;
        r += (src[p] as number) * w;
        g += (src[p + 1] as number) * w;
        b += (src[p + 2] as number) * w;
      }
      rows[rowOut + x * 3] = r;
      rows[rowOut + x * 3 + 1] = g;
      rows[rowOut + x * 3 + 2] = b;
    }
  }

  const out = new Uint8Array(width * height * 3);
  const rowLength = width * 3;
  for (let y = 0; y < height; y++) {
    const first = vertical.start[y] as number;
    const taps = vertical.count[y] as number;
    for (let i = 0; i < rowLength; i++) {
      let v = 0;
      for (let k = 0; k < taps; k++) {
        v +=
          (rows[(first + k) * rowLength + i] as number) *
          (vertical.weights[y * vertical.stride + k] as number);
      }
      out[y * rowLength + i] = Math.min(255, Math.max(0, Math.round(v)));
    }
  }
  return { width, height, data: out };
}
