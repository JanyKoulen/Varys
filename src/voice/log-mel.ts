// Whisper's log-mel features of 8 seconds of 16 kHz audio, as the turn model (turn-model.ts)
// reads them: 80 mel bands by 800 frames of 10 ms. The steps follow Hugging Face's
// WhisperFeatureExtractor (Apache-2.0) as Pipecat's Smart Turn uses it: the audio scaled to zero
// mean and unit variance, a periodic Hann window of 400 samples every 160, the power spectrum
// on Slaney's mel scale, log10, at most 8 below the loudest, then (x + 4) / 4.

export const melSampleRate = 16_000;
export const melSeconds = 8;
export const melBands = 80;
export const melFrames = 800;
const windowLength = 400;
const hop = 160;
const bins = windowLength / 2 + 1;

/** Hertz to mels on Slaney's scale: linear below 1 kHz, logarithmic above. */
function toMel(hz: number): number {
  return hz < 1000 ? (3 * hz) / 200 : 15 + Math.log(hz / 1000) * (27 / Math.log(6.4));
}

function toHz(mel: number): number {
  return mel < 15 ? (200 * mel) / 3 : 1000 * Math.exp((Math.log(6.4) / 27) * (mel - 15));
}

interface Filter {
  /** The first bin it weighs. */
  from: number;
  weights: Float64Array;
}

/** Triangular filters from 0 to 8 kHz, each scaled to the same area, kept to the bins they weigh. */
function melFilters(): Filter[] {
  const top = toMel(melSampleRate / 2);
  const edges = Array.from({ length: melBands + 2 }, (_, i) => toHz((top * i) / (melBands + 1)));
  return Array.from({ length: melBands }, (_, band) => {
    const [low, mid, high] = [edges[band] ?? 0, edges[band + 1] ?? 0, edges[band + 2] ?? 0];
    const filter = new Float64Array(bins);
    for (let bin = 0; bin < bins; bin += 1) {
      const hz = (bin * melSampleRate) / 2 / (bins - 1);
      const rising = (hz - low) / (mid - low);
      const falling = (high - hz) / (high - mid);
      filter[bin] = (Math.max(0, Math.min(rising, falling)) * 2) / (high - low);
    }
    const from = filter.findIndex((weight) => weight > 0);
    const to = filter.findLastIndex((weight) => weight > 0);
    return from < 0
      ? { from: 0, weights: new Float64Array(0) }
      : { from, weights: filter.slice(from, to + 1) };
  });
}

/**
 * A discrete Fourier transform of `windowLength` complex samples, in place, split by the
 * factors of 400 (mixed-radix Cooley-Tukey, decimation in time): the input is read in
 * digit-reversed order, then each stage turns `radix` transforms into one `radix` times as long,
 * with a radix-4 or radix-5 butterfly.
 */
function fourier(): (re: Float64Array, im: Float64Array) => void {
  const factors = [4, 4, 5, 5] as const;
  const order = new Int32Array(windowLength);
  const reorder = (offset: number, stride: number, n: number, level: number, at: number) => {
    if (n === 1) {
      order[at] = offset;
      return;
    }
    const radix = factors[level] as number;
    for (let r = 0; r < radix; r += 1) {
      reorder(offset + r * stride, stride * radix, n / radix, level + 1, at + (r * n) / radix);
    }
  };
  reorder(0, 1, windowLength, 0, 0);
  // From the shortest transforms up: each stage's radix, length, and twiddles [(r - 1) * part + k].
  let n = 1;
  const stages = [...factors].reverse().map((radix) => {
    const part = n;
    n *= radix;
    const cos = new Float64Array((radix - 1) * part);
    const sin = new Float64Array((radix - 1) * part);
    for (let r = 1; r < radix; r += 1) {
      for (let k = 0; k < part; k += 1) {
        cos[(r - 1) * part + k] = Math.cos((-2 * Math.PI * r * k) / n);
        sin[(r - 1) * part + k] = Math.sin((-2 * Math.PI * r * k) / n);
      }
    }
    return { radix, n, part, cos, sin };
  });
  // The fifth roots of unity, for the radix-5 butterfly.
  const c1 = Math.cos((2 * Math.PI) / 5);
  const c2 = Math.cos((4 * Math.PI) / 5);
  const s1 = Math.sin((2 * Math.PI) / 5);
  const s2 = Math.sin((4 * Math.PI) / 5);
  const xRe = new Float64Array(windowLength);
  const xIm = new Float64Array(windowLength);
  return (re, im) => {
    for (let i = 0; i < windowLength; i += 1) {
      const from = order[i] as number;
      xRe[i] = re[from] as number;
      xIm[i] = im[from] as number;
    }
    for (const { radix, n, part, cos, sin } of stages) {
      for (let block = 0; block < windowLength; block += n) {
        for (let k = 0; k < part; k += 1) {
          const i0 = block + k;
          const i1 = i0 + part;
          const i2 = i1 + part;
          const i3 = i2 + part;
          // Each sub-transform's value, turned by its twiddle.
          const a0r = xRe[i0] as number;
          const a0i = xIm[i0] as number;
          const w1r = cos[k] as number;
          const w1i = sin[k] as number;
          const a1r = (xRe[i1] as number) * w1r - (xIm[i1] as number) * w1i;
          const a1i = (xRe[i1] as number) * w1i + (xIm[i1] as number) * w1r;
          const w2r = cos[part + k] as number;
          const w2i = sin[part + k] as number;
          const a2r = (xRe[i2] as number) * w2r - (xIm[i2] as number) * w2i;
          const a2i = (xRe[i2] as number) * w2i + (xIm[i2] as number) * w2r;
          const w3r = cos[2 * part + k] as number;
          const w3i = sin[2 * part + k] as number;
          const a3r = (xRe[i3] as number) * w3r - (xIm[i3] as number) * w3i;
          const a3i = (xRe[i3] as number) * w3i + (xIm[i3] as number) * w3r;
          if (radix === 4) {
            const b0r = a0r + a2r;
            const b0i = a0i + a2i;
            const b1r = a0r - a2r;
            const b1i = a0i - a2i;
            const b2r = a1r + a3r;
            const b2i = a1i + a3i;
            const b3r = a1r - a3r;
            const b3i = a1i - a3i;
            xRe[i0] = b0r + b2r;
            xIm[i0] = b0i + b2i;
            xRe[i1] = b1r + b3i;
            xIm[i1] = b1i - b3r;
            xRe[i2] = b0r - b2r;
            xIm[i2] = b0i - b2i;
            xRe[i3] = b1r - b3i;
            xIm[i3] = b1i + b3r;
            continue;
          }
          const i4 = i3 + part;
          const w4r = cos[3 * part + k] as number;
          const w4i = sin[3 * part + k] as number;
          const a4r = (xRe[i4] as number) * w4r - (xIm[i4] as number) * w4i;
          const a4i = (xRe[i4] as number) * w4i + (xIm[i4] as number) * w4r;
          const p1r = a1r + a4r;
          const p1i = a1i + a4i;
          const m1r = a1r - a4r;
          const m1i = a1i - a4i;
          const p2r = a2r + a3r;
          const p2i = a2i + a3i;
          const m2r = a2r - a3r;
          const m2i = a2i - a3i;
          const u1r = a0r + c1 * p1r + c2 * p2r;
          const u1i = a0i + c1 * p1i + c2 * p2i;
          const u2r = a0r + c2 * p1r + c1 * p2r;
          const u2i = a0i + c2 * p1i + c1 * p2i;
          const v1r = s1 * m1i + s2 * m2i;
          const v1i = -(s1 * m1r + s2 * m2r);
          const v2r = s2 * m1i - s1 * m2i;
          const v2i = -(s2 * m1r - s1 * m2r);
          xRe[i0] = a0r + p1r + p2r;
          xIm[i0] = a0i + p1i + p2i;
          xRe[i1] = u1r + v1r;
          xIm[i1] = u1i + v1i;
          xRe[i4] = u1r - v1r;
          xIm[i4] = u1i - v1i;
          xRe[i2] = u2r + v2r;
          xIm[i2] = u2i + v2i;
          xRe[i3] = u2r - v2r;
          xIm[i3] = u2i - v2i;
        }
      }
    }
    re.set(xRe);
    im.set(xIm);
  };
}

let shared:
  | { filters: Filter[]; window: Float64Array; dft: ReturnType<typeof fourier> }
  | undefined;

/**
 * The features of the last 8 seconds of `audio` (16 kHz samples from -1 to 1): shorter audio
 * gets silence in front, so it ends where the 8 seconds end. Returned as [band][frame], flat.
 */
export function logMel(audio: Float32Array): Float32Array {
  shared ??= {
    filters: melFilters(),
    window: Float64Array.from(
      { length: windowLength },
      (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / windowLength),
    ),
    dft: fourier(),
  };
  const { filters, window, dft } = shared;
  const length = melSampleRate * melSeconds;
  const samples = new Float64Array(length);
  const kept = audio.subarray(Math.max(0, audio.length - length));
  samples.set(kept, length - kept.length);

  let mean = 0;
  for (let i = 0; i < length; i += 1) mean += samples[i] as number;
  mean /= length;
  let variance = 0;
  for (let i = 0; i < length; i += 1) variance += ((samples[i] as number) - mean) ** 2;
  const scale = 1 / Math.sqrt(variance / length + 1e-7);
  for (let i = 0; i < length; i += 1) samples[i] = ((samples[i] as number) - mean) * scale;

  // Centred frames: the audio is mirrored at both ends by half a window.
  const half = windowLength / 2;
  const at = (i: number) => {
    const mirrored = i < 0 ? -i : i >= length ? 2 * (length - 1) - i : i;
    return samples[mirrored] as number;
  };
  const features = new Float32Array(melBands * melFrames);
  const re = new Float64Array(windowLength);
  const im = new Float64Array(windowLength);
  const power = new Float64Array(bins);
  let loudest = Number.NEGATIVE_INFINITY;
  /** Frames that lie wholly in the silence in front are all alike: worked out once. */
  let silentFrame: Float64Array | undefined;
  const firstSound = length - kept.length;
  for (let frame = 0; frame < melFrames; frame += 1) {
    const start = frame * hop - half;
    const silent = start >= 0 && start + windowLength <= firstSound;
    let bands = silent ? silentFrame : undefined;
    if (bands === undefined) {
      const inside = start >= 0 && start + windowLength <= length;
      for (let i = 0; i < windowLength; i += 1) {
        const sample = inside ? (samples[start + i] as number) : at(start + i);
        re[i] = sample * (window[i] as number);
        im[i] = 0;
      }
      dft(re, im);
      for (let bin = 0; bin < bins; bin += 1) {
        power[bin] = (re[bin] as number) ** 2 + (im[bin] as number) ** 2;
      }
      bands = new Float64Array(melBands);
      for (let band = 0; band < melBands; band += 1) {
        const { from, weights } = filters[band] as Filter;
        let energy = 0;
        for (let i = 0; i < weights.length; i += 1) {
          energy += (weights[i] as number) * (power[from + i] as number);
        }
        bands[band] = Math.log10(Math.max(energy, 1e-10));
      }
      if (silent) silentFrame = bands;
    }
    for (let band = 0; band < melBands; band += 1) {
      const value = bands[band] as number;
      features[band * melFrames + frame] = value;
      if (value > loudest) loudest = value;
    }
  }
  for (let i = 0; i < features.length; i += 1) {
    features[i] = (Math.max(features[i] as number, loudest - 8) + 4) / 4;
  }
  return features;
}
