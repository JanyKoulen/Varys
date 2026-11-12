import { describe, expect, it } from "vitest";
import type { RgbImage } from "../../src/vision/image.js";
import {
  findRepetition,
  frameDistance,
  motionLevel,
  pickKeyFrames,
  type Sample,
  thumbnail,
} from "../../src/vision/key-frames.js";

const width = 64;
const height = 36;

/** A grey room with a dark block, its top at `y`, and a little camera noise. */
function scene(
  y: number,
  options: { x?: number; light?: number; noise?: () => number } = {},
): RgbImage {
  const data = new Uint8Array(width * height * 3);
  const x = options.x ?? 26;
  const light = options.light ?? 180;
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const inBlock = column >= x && column < x + 12 && row >= y && row < y + 10;
      const value = Math.max(0, Math.min(255, (inBlock ? 40 : light) + (options.noise?.() ?? 0)));
      data.set([value, value, value], (row * width + column) * 3);
    }
  }
  return { width, height, data };
}

/** A repeatable pseudo-random noise of about ±2. */
function noise(seed = 1) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return (state / 2147483648 - 0.5) * 4;
  };
}

/** Frames every `stepMs`, each with its movement since the one before. */
function samples(frames: RgbImage[], stepMs = 333, start = 1_000_000): Sample[] {
  const out: Sample[] = [];
  frames.forEach((frame, index) => {
    const thumb = thumbnail(frame);
    const previous = out.at(-1);
    out.push({
      at: start + index * stepMs,
      thumb,
      ...(previous === undefined ? {} : { motion: frameDistance(previous.thumb, thumb) }),
    });
  });
  return out;
}

describe("thumbnails", () => {
  it("ignore the camera adjusting its exposure but see a move", () => {
    const base = thumbnail(scene(5));
    expect(frameDistance(base, thumbnail(scene(5, { light: 190 })))).toBeLessThan(1.5);
    expect(frameDistance(base, thumbnail(scene(5, { noise: noise() })))).toBeLessThan(1.5);
    expect(frameDistance(base, thumbnail(scene(20)))).toBeGreaterThan(4);
  });

  it("turn movement into a level from 0 to 9", () => {
    expect(motionLevel(0.5)).toBe(0);
    expect(motionLevel(3)).toBe(2);
    expect(motionLevel(100)).toBe(9);
  });
});

describe("key frames", () => {
  it("picks the start and the views most unlike it, at their stillest", () => {
    const random = noise(3);
    // Still at the top, a move down, still at the bottom, a move to the side.
    const frames = [
      ...Array.from({ length: 10 }, () => scene(2, { noise: random })),
      ...[6, 10, 14, 18].map((y) => scene(y, { noise: random })),
      ...Array.from({ length: 10 }, () => scene(22, { noise: random })),
      ...[30, 34, 38, 42].map((x) => scene(22, { x, noise: random })),
      ...Array.from({ length: 10 }, () => scene(22, { x: 46, noise: random })),
    ];
    const all = samples(frames);
    const picked = pickKeyFrames(all, 4);
    expect(picked[0]).toBe(0);
    // The bottom and the side, each taken while still, not mid-move.
    const bottom = picked.find((index) => index >= 14 && index <= 23);
    const side = picked.find((index) => index >= 29);
    expect(bottom).toBeDefined();
    expect(side).toBeDefined();
    expect(all[bottom ?? 0]?.motion).toBeLessThan(1.5);
    expect(all[side ?? 0]?.motion).toBeLessThan(1.5);
    expect(picked).toEqual([...picked].sort((a, b) => a - b));
    // Two frames: the start and whichever end is least like it.
    expect(pickKeyFrames(all, 2)).toHaveLength(2);
  });

  it("gives one frame when nothing changed, and only frames whose picture was kept", () => {
    const random = noise(5);
    const still = samples(Array.from({ length: 30 }, () => scene(10, { noise: random })));
    expect(pickKeyFrames(still, 5)).toEqual([0]);
    expect(pickKeyFrames(still, 0)).toEqual([]);
    expect(pickKeyFrames(still, 3, { pickable: (index) => index >= 4 })).toEqual([4]);
    expect(pickKeyFrames([], 3)).toEqual([]);
  });
});

describe("repetition", () => {
  const moving = (periodMs: number, seconds: number, stepMs = 333, seed = 7) => {
    const random = noise(seed);
    const count = Math.round((seconds * 1000) / stepMs);
    return samples(
      Array.from({ length: count }, (_, index) =>
        scene(Math.round(13 + 11 * Math.cos((2 * Math.PI * index * stepMs) / periodMs)), {
          noise: random,
        }),
      ),
      stepMs,
    );
  };

  it("counts repeats between still stretches, with a little time between frames varying", () => {
    const random = noise(13);
    const frames = [
      ...Array.from({ length: 15 }, () => scene(2, { noise: random })),
      ...Array.from({ length: 72 }, (_, index) =>
        scene(Math.round(13 - 11 * Math.cos((2 * Math.PI * index * 333) / 2400)), {
          noise: random,
        }),
      ),
      ...Array.from({ length: 15 }, () => scene(2, { noise: random })),
    ];
    const all = samples(frames).map((sample, index) => ({
      ...sample,
      at: sample.at + (index % 3) * 40,
    }));
    const found = findRepetition(all);
    expect(found?.count).toBeGreaterThanOrEqual(9);
    expect(found?.count).toBeLessThanOrEqual(11);
    expect(found?.periodMs).toBeGreaterThan(2100);
    expect(found?.periodMs).toBeLessThan(2700);
  });

  it("counts a movement that repeats, and how often", () => {
    const found = findRepetition(moving(3000, 30));
    expect(found?.periodMs).toBeGreaterThan(2700);
    expect(found?.periodMs).toBeLessThan(3300);
    expect(found?.count).toBeGreaterThanOrEqual(9);
    expect(found?.count).toBeLessThanOrEqual(11);
    const quick = findRepetition(moving(1500, 20, 250));
    expect(quick?.periodMs).toBeGreaterThan(1300);
    expect(quick?.periodMs).toBeLessThan(1700);
  });

  it("finds none in stillness, a single move or too few repeats", () => {
    const random = noise(9);
    expect(
      findRepetition(samples(Array.from({ length: 60 }, () => scene(10, { noise: random })))),
    ).toBeUndefined();
    const once = samples(
      Array.from({ length: 60 }, (_, index) => scene(index < 30 ? 2 : 22, { noise: random })),
    );
    expect(findRepetition(once)).toBeUndefined();
    expect(findRepetition(moving(4000, 6))).toBeUndefined();
    // Faster than the frames can follow: it would fold into a slower rhythm that isn't there.
    expect(findRepetition(moving(800, 30))).toBeUndefined();
    // Moving about at random isn't a repeat.
    const wander = noise(11);
    let y = 13;
    const wandering = samples(
      Array.from({ length: 90 }, () => {
        y = Math.max(0, Math.min(26, y + Math.round(wander() * 2)));
        return scene(y, { noise: wander });
      }),
    );
    expect(findRepetition(wandering)).toBeUndefined();
  });
});
