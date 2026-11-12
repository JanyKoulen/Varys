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
/** How alike two periods in a row must be, from -1 to 1. */
const minLikeness = 0.5;
/** ...and the whole stretch with itself one period on. */
const minStretchLikeness = 0.6;
/** Half a period on, a movement that goes and comes back looks unlike itself: at most this. */
const maxHalfLikeness = 0;
/** A shorter period this nearly as alike is the real one, and the longer one a multiple of it. */
const nearlyAsAlike = 0.85;
/** From one stretch of the movement to the next, its period changes by at most this factor. */
const maxPeriodChange = 1.35;

/**
 * A movement that repeats, such as someone doing the same motion again and again, a pendulum
 * or a machine's cycle: how many times and how often. Undefined unless at least three
 * repeats stand out clearly. The repeats may be only part of the samples, as when someone sets
 * up, does a set and gets up again, and may slow down as they tire.
 */
export function findRepetition(looks: readonly Sample[]): Repetition | undefined {
  // A frame looked at again says nothing new, and would make the movement look like it stops
  // and jumps: only new frames count, with the movement drawn straight between them.
  const samples = looks.filter((sample, index) => sample.thumb !== looks[index - 1]?.thumb);
  const first = samples[0];
  const last = samples.at(-1);
  if (first === undefined || last === undefined || samples.length < 12) return undefined;
  if (last.at - first.at < 3 * minPeriodMs) return undefined;
  // Even steps, twice as fine as the frames came, so a lag is a fixed time.
  const steps = samples.slice(1).map((sample, index) => sample.at - (samples[index] as Sample).at);
  const frameMs = Math.min(1000, Math.max(50, median(steps)));
  const step = frameMs / 2;
  // Two frames a repeat is the fastest the frames can show; anything faster folds into a slower
  // false rhythm, so it is looked for too, and then left uncounted.
  const minLag = Math.ceil((2 * frameMs) / step);
  const maxLag = Math.min(
    Math.floor(maxPeriodMs / step),
    Math.floor((last.at - first.at) / step / 3),
  );
  if (maxLag <= minLag) return undefined;
  // Where it repeats, along the main way the picture changes, or failing that the main way it
  // moves back and forth: one big change, like someone getting up, can outweigh the first.
  let stretch: { from: number; to: number; lag: number } | undefined;
  for (const signal of [mainChange(samples), mainMovement(samples)]) {
    // Lightly smoothed, so a frame shown twice doesn't look like a stop.
    const found = repeatingStretch(smooth(evenly(samples, signal, step), 1), minLag, maxLag);
    if (
      found !== undefined &&
      (stretch === undefined || found.to - found.from > stretch.to - stretch.from)
    ) {
      stretch = found;
    }
  }
  if (stretch === undefined) return undefined;
  const from = first.at + stretch.from * step;
  const to = first.at + stretch.to * step;
  // Counted on the main way the picture changes within the stretch: there, that is the
  // movement that repeats.
  const inside = samples.filter((sample) => sample.at >= from && sample.at <= to);
  if (inside.length < 6) return undefined;
  const signal = mainChange(inside);
  const part = evenly(inside, signal, step);
  // Camera noise also repeats now and then: the change must be big enough to be a movement.
  const sorted = [...part].sort((a, b) => a - b);
  const range =
    (sorted[Math.floor(sorted.length * 0.9)] ?? 0) - (sorted[Math.floor(sorted.length * 0.1)] ?? 0);
  if (range / Math.sqrt(first.thumb.length) < minSwing) return undefined;
  // A movement faster than the frames can follow jumps from one frame to the next by about as
  // much as its whole swing, and folds into a slower rhythm that isn't there: don't count it.
  const jumps = signal
    .slice(1, -1)
    .map((value, index) => Math.abs(value - ((signal[index] ?? 0) + (signal[index + 2] ?? 0)) / 2));
  if (median(jumps) > maxJump * range) return undefined;
  const peaks = findPeaks(
    smooth(detrend(part), Math.max(1, Math.round(stretch.lag / 6))),
    Math.max(1, Math.round(stretch.lag * 0.6)),
  );
  // Most repeats must come about one period apart, or the count means little.
  const gaps = peaks.slice(1).map((peak, index) => peak - (peaks[index] as number));
  const typical = median(gaps);
  const regular = gaps.filter((gap) => gap >= 0.6 * typical && gap <= 1.6 * typical).length;
  if (peaks.length < 3 || regular < 0.75 * gaps.length) return undefined;
  if (typical * step < minPeriodMs || typical * step > maxPeriodMs) return undefined;
  if (stretchLikeness(part, typical) < minStretchLikeness) return undefined;
  const startsAt = (inside[0] as Sample).at;
  return {
    count: peaks.length,
    periodMs: typical * step,
    from: startsAt + (peaks[0] as number) * step,
    to: startsAt + (peaks.at(-1) as number) * step,
  };
}

/**
 * How alike the movement is with itself about one period on, through the stretch: piece by
 * piece of a few periods each, so a set that slows down still counts, while a wander that
 * happened to turn back a few times doesn't.
 */
function stretchLikeness(part: readonly number[], period: number): number {
  const pieceLength = Math.round(4 * period);
  const pieces = Math.max(1, Math.floor(part.length / pieceLength));
  const size = Math.floor(part.length / pieces);
  let total = 0;
  for (let piece = 0; piece < pieces; piece += 1) {
    const values = detrend(
      part.slice(piece * size, piece === pieces - 1 ? part.length : (piece + 1) * size),
    );
    let best = -1;
    for (let lag = Math.round(0.75 * period); lag <= Math.round(1.35 * period); lag += 1) {
      if (lag < 1 || lag > values.length - period) continue;
      best = Math.max(best, pearson(pairSums(values, lag), 0, values.length));
    }
    total += best;
  }
  return total / pieces;
}

/** The signal at even steps from the first sample on, each step between two samples drawn straight. */
function evenly(samples: readonly Sample[], signal: readonly number[], step: number): number[] {
  const first = samples[0] as Sample;
  const last = samples.at(-1) as Sample;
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
  return even;
}

/**
 * The longest stretch of `values` that repeats, in steps, with its typical period. At each
 * point Varys compares the next two periods with the two after them, for every period it could
 * be: a movement repeats there if they are alike, and half a period on unlike, since it went
 * and came back. The shortest such period wins over its multiples. Neighbouring points whose
 * periods differ by little make one stretch, so a set that slows down is still one.
 */
function repeatingStretch(
  values: readonly number[],
  minLag: number,
  maxLag: number,
): { from: number; to: number; lag: number } | undefined {
  const n = values.length;
  const pairs = new Map<number, PairSums>();
  const sumsAt = (lag: number) => {
    let sums = pairs.get(lag);
    if (sums === undefined) {
      sums = pairSums(values, lag);
      pairs.set(lag, sums);
    }
    return sums;
  };
  // How alike each point's next two periods are with the two after them, for each period.
  const alike: Float32Array[] = [];
  const turns: Uint8Array[] = [];
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    const likeness = new Float32Array(n).fill(Number.NaN);
    const turned = new Uint8Array(n);
    const sums = sumsAt(lag);
    const half = sumsAt(Math.max(1, Math.round(lag / 2)));
    for (let start = 0; start + 3 * lag <= n; start += 1) {
      likeness[start] = pearson(sums, start, 2 * lag);
      turned[start] = pearson(half, start, 2 * lag) <= maxHalfLikeness ? 1 : 0;
    }
    alike.push(likeness);
    turns.push(turned);
  }
  // Each point's period: the shortest one nearly as alike as the best, that is a top among its
  // neighbours and turns back half-way.
  const periodAt: Array<number | undefined> = [];
  for (let start = 0; start < n; start += 1) {
    let best = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < alike.length; index += 1) {
      const value = alike[index]?.[start] ?? Number.NaN;
      if (turns[index]?.[start] === 1 && value > best) best = value;
    }
    if (!(best >= minLikeness)) {
      periodAt.push(undefined);
      continue;
    }
    let chosen: number | undefined;
    for (let index = 0; index < alike.length && chosen === undefined; index += 1) {
      const value = alike[index]?.[start] ?? Number.NaN;
      const before = alike[index - 1]?.[start] ?? Number.NEGATIVE_INFINITY;
      const after = alike[index + 1]?.[start] ?? Number.NEGATIVE_INFINITY;
      if (turns[index]?.[start] !== 1 || !(value >= nearlyAsAlike * best)) continue;
      if (value >= before && value >= after) chosen = minLag + index;
    }
    periodAt.push(chosen);
  }
  // Neighbouring points with about the same period make one stretch; the one that holds the
  // most periods wins.
  let found: { from: number; to: number; lag: number; periods: number } | undefined;
  let start = 0;
  while (start < n) {
    const lag = periodAt[start];
    if (lag === undefined) {
      start += 1;
      continue;
    }
    const lags = [lag];
    let end = start;
    let previous = lag;
    let next = start + 1;
    while (next < n) {
      const nextLag = periodAt[next];
      if (nextLag !== undefined) {
        if (Math.max(nextLag, previous) / Math.min(nextLag, previous) > maxPeriodChange) break;
        lags.push(nextLag);
        previous = nextLag;
        end = next;
      } else if (next - end > previous) {
        break;
      }
      next += 1;
    }
    const typical = median(lags);
    const to = Math.min(n, end + 3 * (periodAt[end] ?? typical));
    const periods = (to - start) / typical;
    if (found === undefined || periods > found.periods) {
      found = { from: start, to, lag: typical, periods };
    }
    start = end + 1;
  }
  return found;
}

/** Running sums of each value, its square, and its product with the one `lag` steps later. */
interface PairSums {
  a: Float64Array;
  b: Float64Array;
  aa: Float64Array;
  bb: Float64Array;
  ab: Float64Array;
}

function pairSums(values: readonly number[], lag: number): PairSums {
  const count = Math.max(0, values.length - lag);
  const sums = {
    a: new Float64Array(count + 1),
    b: new Float64Array(count + 1),
    aa: new Float64Array(count + 1),
    bb: new Float64Array(count + 1),
    ab: new Float64Array(count + 1),
  };
  for (let index = 0; index < count; index += 1) {
    const a = values[index] ?? 0;
    const b = values[index + lag] ?? 0;
    sums.a[index + 1] = (sums.a[index] ?? 0) + a;
    sums.b[index + 1] = (sums.b[index] ?? 0) + b;
    sums.aa[index + 1] = (sums.aa[index] ?? 0) + a * a;
    sums.bb[index + 1] = (sums.bb[index] ?? 0) + b * b;
    sums.ab[index + 1] = (sums.ab[index] ?? 0) + a * b;
  }
  return sums;
}

/** How alike `count` values from `start` are with those `lag` steps later, from -1 to 1. */
function pearson(sums: PairSums, start: number, count: number): number {
  const end = Math.min(start + count, sums.a.length - 1);
  const size = end - start;
  if (size < 2) return 0;
  const take = (array: Float64Array) => (array[end] ?? 0) - (array[start] ?? 0);
  const a = take(sums.a);
  const b = take(sums.b);
  const covariance = take(sums.ab) - (a * b) / size;
  const spreadA = take(sums.aa) - (a * a) / size;
  const spreadB = take(sums.bb) - (b * b) / size;
  const scale = Math.sqrt(Math.max(0, spreadA) * Math.max(0, spreadB));
  return scale <= 1e-9 ? 0 : covariance / scale;
}

/** Each sample's position along the main way the thumbnails change (their first component). */
function mainChange(samples: readonly Sample[]): number[] {
  const thumbs = samples.map((sample) => sample.thumb);
  const mean = average(thumbs);
  const centred = (index: number, direction: Float64Array) =>
    dotWith(thumbs[index] as Float32Array, direction) - dotWith(mean, direction);
  // Power iteration on the thumbnails' covariance, starting from the one furthest from the mean.
  let furthest = 0;
  let furthestDistance = -1;
  thumbs.forEach((thumb, index) => {
    let distance = 0;
    for (let pixel = 0; pixel < thumb.length; pixel += 1) {
      distance += ((thumb[pixel] ?? 0) - (mean[pixel] ?? 0)) ** 2;
    }
    if (distance > furthestDistance) {
      furthestDistance = distance;
      furthest = index;
    }
  });
  const start = new Float64Array(mean.length);
  const far = thumbs[furthest] ?? start;
  for (let pixel = 0; pixel < start.length; pixel += 1) {
    start[pixel] = (far[pixel] ?? 0) - (mean[pixel] ?? 0);
  }
  const direction = powerIteration(thumbs, start, (projected, along) => {
    // Each thumbnail's part in the next direction is how far along it lies from the mean; the
    // mean's own part adds up to nothing.
    const fromMean = dotWith(mean, along);
    return projected.map((value) => value - fromMean);
  });
  return thumbs.map((_, index) => centred(index, direction));
}

/**
 * Each sample's position along the main way the picture moves back and forth: the direction
 * most of the change from one frame to the next goes along. A movement done again and again
 * adds up there, while a single big change, like someone getting up and leaving, happens once.
 */
function mainMovement(samples: readonly Sample[]): number[] {
  const thumbs = samples.map((sample) => sample.thumb);
  const mean = average(thumbs);
  // Power iteration on the moves' covariance, starting from the biggest move.
  let biggest = 1;
  let biggestSize = -1;
  for (let index = 1; index < thumbs.length; index += 1) {
    const before = thumbs[index - 1] as Float32Array;
    const after = thumbs[index] as Float32Array;
    let size = 0;
    for (let pixel = 0; pixel < after.length; pixel += 1) {
      size += ((after[pixel] ?? 0) - (before[pixel] ?? 0)) ** 2;
    }
    if (size > biggestSize) {
      biggestSize = size;
      biggest = index;
    }
  }
  const start = new Float64Array(mean.length);
  const after = thumbs[biggest];
  const before = thumbs[biggest - 1];
  if (after !== undefined && before !== undefined) {
    for (let pixel = 0; pixel < start.length; pixel += 1) {
      start[pixel] = (after[pixel] ?? 0) - (before[pixel] ?? 0);
    }
  }
  const direction = powerIteration(thumbs, start, (projected) => {
    // A move from one frame to the next counts for the frame after it, and against the one
    // before.
    const parts = new Float64Array(projected.length);
    for (let index = 1; index < projected.length; index += 1) {
      const along = (projected[index] ?? 0) - (projected[index - 1] ?? 0);
      parts[index] = (parts[index] ?? 0) + along;
      parts[index - 1] = (parts[index - 1] ?? 0) - along;
    }
    return parts;
  });
  return thumbs.map((thumb) => dotWith(thumb, direction) - dotWith(mean, direction));
}

/**
 * The main direction of a covariance made of the thumbnails: each round, every thumbnail is
 * projected on the direction, `parts` turns those into how much of each thumbnail goes into the
 * next direction, and the sum is the next direction. Thirty rounds settle it.
 */
function powerIteration(
  thumbs: readonly Float32Array[],
  start: Float64Array,
  parts: (projected: Float64Array, direction: Float64Array) => Float64Array,
): Float64Array {
  let direction = normalised(start);
  for (let round = 0; round < 30; round += 1) {
    const projected = new Float64Array(thumbs.length);
    thumbs.forEach((thumb, index) => {
      projected[index] = dotWith(thumb, direction);
    });
    const weights = parts(projected, direction);
    const next = new Float64Array(direction.length);
    thumbs.forEach((thumb, index) => {
      const weight = weights[index] ?? 0;
      if (weight === 0) return;
      for (let pixel = 0; pixel < next.length; pixel += 1) {
        next[pixel] = (next[pixel] ?? 0) + weight * (thumb[pixel] ?? 0);
      }
    });
    const length = Math.sqrt(dotWith(next, next));
    if (length === 0) break;
    direction = normalised(next);
  }
  return direction;
}

function average(thumbs: readonly Float32Array[]): Float64Array {
  const mean = new Float64Array(thumbs[0]?.length ?? 0);
  for (const thumb of thumbs) {
    for (let pixel = 0; pixel < mean.length; pixel += 1) {
      mean[pixel] = (mean[pixel] ?? 0) + (thumb[pixel] ?? 0) / thumbs.length;
    }
  }
  return mean;
}

function dotWith(a: Float32Array | Float64Array, b: Float64Array): number {
  let sum = 0;
  for (let index = 0; index < b.length; index += 1) sum += (a[index] ?? 0) * (b[index] ?? 0);
  return sum;
}

function normalised(vector: Float64Array): Float64Array {
  const length = Math.sqrt(dotWith(vector, vector)) || 1;
  const unit = new Float64Array(vector.length);
  for (let index = 0; index < vector.length; index += 1)
    unit[index] = (vector[index] ?? 0) / length;
  return unit;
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
