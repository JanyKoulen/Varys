import type { RgbImage } from "./image.js";
import { resizeRgb } from "./image.js";

// Looking at a stretch of time without sending every frame: each frame becomes a tiny grey
// picture, cheap to compare, and from those Varys measures how much moved, finds a movement
// that repeats, and picks the few frames that differ most from each other. Plain arithmetic
// on 576 numbers per frame; no model runs.

export const thumbWidth = 32;
export const thumbHeight = 18;

/**
 * A frame as 32 x 18 grey values with their average taken out, so a camera adjusting its
 * exposure doesn't count as a change.
 */
export function thumbnail(image: RgbImage): Float32Array {
  const small = resizeRgb(image, thumbWidth, thumbHeight);
  const grey = new Float32Array(thumbWidth * thumbHeight);
  let sum = 0;
  for (let index = 0; index < grey.length; index += 1) {
    const value =
      0.299 * (small.data[index * 3] ?? 0) +
      0.587 * (small.data[index * 3 + 1] ?? 0) +
      0.114 * (small.data[index * 3 + 2] ?? 0);
    grey[index] = value;
    sum += value;
  }
  const mean = sum / grey.length;
  for (let index = 0; index < grey.length; index += 1) grey[index] = (grey[index] ?? 0) - mean;
  return grey;
}

/** How different two thumbnails are: the average difference per pixel, from 0 to 255. */
export function frameDistance(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let index = 0; index < a.length; index += 1) {
    sum += Math.abs((a[index] ?? 0) - (b[index] ?? 0));
  }
  return a.length === 0 ? 0 : sum / a.length;
}

/** Below this, two frames differ by no more than camera noise. */
export const stillDistance = 1.5;
/** A frame this different from every chosen one shows something new. */
const newViewDistance = 4;

/**
 * Movement between two frames from 0 (still) to 9 (most of the picture changing). A person
 * walking across a phone's view is around 5 to 8; typing at a desk, 1 or 2.
 */
export function motionLevel(distance: number): number {
  if (distance < stillDistance) return 0;
  return Math.min(9, Math.ceil(distance / 2.5));
}

export interface Sample {
  /** Milliseconds since the epoch. */
  at: number;
  thumb: Float32Array;
  /** Distance to the frame before it; undefined for the first. */
  motion?: number;
}

export interface KeyFrameOptions {
  /** Picked frames are at least this far apart; defaults to the span over twice the count. */
  minGapMs?: number;
  /** Only these samples can be picked, e.g. those whose picture was kept. */
  pickable?: (index: number) => boolean;
}

/**
 * The indexes of up to `count` samples that differ most from each other, in time order. The
 * first pickable sample comes first, as the view at the start; each next one is the frame
 * least like any picked so far, and then the stillest (sharpest) frame just like it nearby. A
 * view that barely changed gives fewer frames.
 */
export function pickKeyFrames(
  samples: readonly Sample[],
  count: number,
  options: KeyFrameOptions = {},
): number[] {
  const pickable = options.pickable ?? (() => true);
  const candidates = samples.map((_, index) => index).filter((index) => pickable(index));
  const first = candidates[0];
  if (count <= 0 || first === undefined) return [];
  const span = (samples.at(-1)?.at ?? 0) - (samples[0]?.at ?? 0);
  const minGapMs = options.minGapMs ?? span / (count * 2);
  const picked = [first];
  while (picked.length < count) {
    let best: number | undefined;
    let bestScore = Number.NEGATIVE_INFINITY;
    let bestDistance = 0;
    for (const index of candidates) {
      const sample = samples[index] as Sample;
      if (picked.some((each) => Math.abs((samples[each] as Sample).at - sample.at) < minGapMs)) {
        continue;
      }
      let nearest = Number.POSITIVE_INFINITY;
      for (const each of picked) {
        nearest = Math.min(nearest, frameDistance(sample.thumb, (samples[each] as Sample).thumb));
      }
      if (nearest < newViewDistance) continue;
      // A frame taken mid-move is blurred: a still one that shows as much is better.
      const score = nearest - 0.5 * (sample.motion ?? 0);
      if (score > bestScore) {
        bestScore = score;
        bestDistance = nearest;
        best = index;
      }
    }
    if (best === undefined) break;
    picked.push(sharpestLike(samples, candidates, best, bestDistance / 2));
  }
  return picked.sort((a, b) => a - b);
}

/** Among frames close in time that look like `index`, the one with the least movement. */
function sharpestLike(
  samples: readonly Sample[],
  candidates: readonly number[],
  index: number,
  within: number,
): number {
  const chosen = samples[index] as Sample;
  let best = index;
  let bestMotion = chosen.motion ?? Number.POSITIVE_INFINITY;
  for (const other of candidates) {
    const sample = samples[other] as Sample;
    if (Math.abs(sample.at - chosen.at) > 1500 || other === index) continue;
    const motion = sample.motion ?? Number.POSITIVE_INFINITY;
    if (motion < bestMotion && frameDistance(sample.thumb, chosen.thumb) <= within) {
      best = other;
      bestMotion = motion;
    }
  }
  return best;
}

export interface Repetition {
  /** How many times the movement happened. */
  count: number;
  /** Time from one to the next. */
  periodMs: number;
  /** When the first and last one were, in milliseconds since the epoch. */
  from: number;
  to: number;
}

const minPeriodMs = 1000;
const maxPeriodMs = 10_000;
/** How far apart, per pixel, the two ends of a repeated movement must look. */
const minSwing = 3;
/** How far a frame may stray from halfway between its neighbours, as a share of the swing. */
const maxJump = 0.65;
/** How alike the movement must be with itself one period later, from 0 to 1. */
const minLikeness = 0.5;

/**
 * A movement that repeats, such as someone doing the same motion again and again, a pendulum
 * or a machine's cycle: how many times and how often. Undefined unless at least three
 * repeats stand out clearly. Works on the main way the picture changes over the samples.
 */
export function findRepetition(samples: readonly Sample[]): Repetition | undefined {
  const first = samples[0];
  const last = samples.at(-1);
  if (first === undefined || last === undefined || samples.length < 12) return undefined;
  const span = last.at - first.at;
  if (span < 3 * minPeriodMs) return undefined;
  const signal = mainChange(samples);
  // Camera noise also has a main direction: the change must be big enough to be a movement.
  const sorted = [...signal].sort((a, b) => a - b);
  const range =
    (sorted[Math.floor(sorted.length * 0.9)] ?? 0) - (sorted[Math.floor(sorted.length * 0.1)] ?? 0);
  if (range / Math.sqrt(first.thumb.length) < minSwing) return undefined;
  // A movement faster than the frames can follow jumps from one frame to the next by about as
  // much as its whole swing, and folds into a slower rhythm that isn't there: don't count it.
  const jumps = signal
    .slice(1, -1)
    .map((value, index) => Math.abs(value - ((signal[index] ?? 0) + (signal[index + 2] ?? 0)) / 2));
  if (median(jumps) > maxJump * range) return undefined;
  // Even steps, twice as fine as the frames came, so a lag is a fixed time.
  const steps = samples.slice(1).map((sample, index) => sample.at - (samples[index] as Sample).at);
  const frameMs = Math.min(1000, Math.max(50, median(steps)));
  const step = frameMs / 2;
  const even: number[] = [];
  let cursor = 0;
  for (let at = first.at; at <= last.at; at += step) {
    while (cursor < samples.length - 2 && (samples[cursor + 1] as Sample).at < at) cursor += 1;
    const left = samples[cursor] as Sample;
    const right = samples[cursor + 1] ?? left;
    const share = right.at === left.at ? 0 : (at - left.at) / (right.at - left.at);
    even.push(
      (signal[cursor] ?? 0) +
        Math.min(1, Math.max(0, share)) * ((signal[cursor + 1] ?? 0) - (signal[cursor] ?? 0)),
    );
  }
  const values = detrend(even);
  // Two frames a repeat is the fastest the frames can show; anything faster folds into a slower
  // false rhythm, so it is looked for too, and then left uncounted.
  const minLag = Math.ceil((2 * frameMs) / step);
  const maxLag = Math.min(Math.floor(maxPeriodMs / step), Math.floor(values.length / 3));
  if (maxLag <= minLag) return undefined;
  const likeness: number[] = [];
  for (let lag = 0; lag <= maxLag; lag += 1) {
    likeness.push(lag < minLag ? 0 : correlation(values, lag));
  }
  const strongest = Math.max(...likeness);
  if (strongest < minLikeness) return undefined;
  // The shortest strong lag, not a multiple of it.
  let lag = likeness.findIndex(
    (value, index) =>
      index >= minLag &&
      value >= 0.85 * strongest &&
      value >= (likeness[index - 1] ?? 0) &&
      value >= (likeness[index + 1] ?? 0),
  );
  if (lag === -1) lag = likeness.indexOf(strongest);
  const periodMs = lag * step;
  if (periodMs < minPeriodMs) return undefined;
  const peaks = findPeaks(smooth(values, Math.max(1, Math.round(lag / 6))), Math.round(lag * 0.6));
  // Most repeats must come about one period apart, or the count means little.
  const gaps = peaks.slice(1).map((peak, index) => peak - (peaks[index] as number));
  const regular = gaps.filter((gap) => gap >= 0.6 * lag && gap <= 1.5 * lag).length;
  if (peaks.length < 3 || regular < 0.75 * gaps.length) return undefined;
  return {
    count: peaks.length,
    periodMs,
    from: first.at + (peaks[0] as number) * step,
    to: first.at + (peaks.at(-1) as number) * step,
  };
}

/** Each sample's position along the main way the thumbnails change (their first component). */
function mainChange(samples: readonly Sample[]): number[] {
  const size = samples[0]?.thumb.length ?? 0;
  const mean: number[] = new Array(size).fill(0);
  for (const sample of samples) {
    for (let index = 0; index < size; index += 1) {
      mean[index] = (mean[index] ?? 0) + (sample.thumb[index] ?? 0) / samples.length;
    }
  }
  const rows = samples.map((sample) =>
    Array.from({ length: size }, (_, index) => (sample.thumb[index] ?? 0) - (mean[index] ?? 0)),
  );
  // Power iteration on the rows' covariance, starting from the row furthest from the mean.
  let direction = rows.reduce(
    (best, row) => (norm(row) > norm(best) ? row : best),
    rows[0] ?? new Array<number>(size).fill(0),
  );
  direction = scaled(direction, 1 / (norm(direction) || 1));
  for (let round = 0; round < 30; round += 1) {
    const next: number[] = new Array(size).fill(0);
    for (const row of rows) {
      const along = dot(row, direction);
      for (let index = 0; index < size; index += 1) {
        next[index] = (next[index] ?? 0) + along * (row[index] ?? 0);
      }
    }
    const length = norm(next);
    if (length === 0) break;
    direction = scaled(next, 1 / length);
  }
  return rows.map((row) => dot(row, direction));
}

function dot(a: readonly number[], b: readonly number[]): number {
  let sum = 0;
  for (let index = 0; index < a.length; index += 1) sum += (a[index] ?? 0) * (b[index] ?? 0);
  return sum;
}

function norm(a: readonly number[]): number {
  return Math.sqrt(dot(a, a));
}

function scaled(a: readonly number[], factor: number): number[] {
  return a.map((value) => value * factor);
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/** Takes out a straight-line drift, so slow change doesn't look like a repeat. */
function detrend(values: readonly number[]): number[] {
  const n = values.length;
  const meanX = (n - 1) / 2;
  const meanY = values.reduce((sum, value) => sum + value, 0) / (n || 1);
  let covariance = 0;
  let variance = 0;
  values.forEach((value, index) => {
    covariance += (index - meanX) * (value - meanY);
    variance += (index - meanX) ** 2;
  });
  const slope = variance === 0 ? 0 : covariance / variance;
  return values.map((value, index) => value - meanY - slope * (index - meanX));
}

/** How alike the signal is with itself `lag` steps later, from -1 to 1. */
function correlation(values: readonly number[], lag: number): number {
  const count = values.length - lag;
  if (count < 2) return 0;
  let meanA = 0;
  let meanB = 0;
  for (let index = 0; index < count; index += 1) {
    meanA += (values[index] ?? 0) / count;
    meanB += (values[index + lag] ?? 0) / count;
  }
  let product = 0;
  let squaresA = 0;
  let squaresB = 0;
  for (let index = 0; index < count; index += 1) {
    const a = (values[index] ?? 0) - meanA;
    const b = (values[index + lag] ?? 0) - meanB;
    product += a * b;
    squaresA += a * a;
    squaresB += b * b;
  }
  const scale = Math.sqrt(squaresA * squaresB);
  return scale === 0 ? 0 : product / scale;
}

function smooth(values: readonly number[], radius: number): number[] {
  return values.map((_, index) => {
    let sum = 0;
    let count = 0;
    for (let other = index - radius; other <= index + radius; other += 1) {
      if (other < 0 || other >= values.length) continue;
      sum += values[other] ?? 0;
      count += 1;
    }
    return sum / count;
  });
}

/**
 * Tops well above the middle, at least `minGap` steps apart, keeping the higher of two close
 * ones, so camera noise in a still stretch isn't a top.
 */
function findPeaks(values: readonly number[], minGap: number): number[] {
  const floor = 0.25 * Math.max(0, ...values);
  const peaks: number[] = [];
  for (let index = 1; index < values.length - 1; index += 1) {
    const value = values[index] ?? 0;
    if (value <= floor || value < (values[index - 1] ?? 0) || value < (values[index + 1] ?? 0)) {
      continue;
    }
    const previous = peaks.at(-1);
    if (previous !== undefined && index - previous < minGap) {
      if (value > (values[previous] ?? 0)) peaks[peaks.length - 1] = index;
      continue;
    }
    peaks.push(index);
  }
  return peaks;
}
