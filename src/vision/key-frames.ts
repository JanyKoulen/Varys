import { type RgbImage, resizeRgb } from "./image.js";

// Looking at a stretch of time without sending every frame: each frame becomes a tiny grey
// picture, cheap to compare, and from those Varys measures how much moved and picks the few
// frames that differ most from each other (a movement that repeats is found in
// repetition.ts). Plain arithmetic on 576 numbers per frame; no model runs.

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
