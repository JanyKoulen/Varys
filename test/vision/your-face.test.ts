import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createYourFace,
  faceProgress,
  faceThreshold,
  loadFaceSamples,
  unlearnable,
} from "../../src/vision/your-face.js";
import { faceOf } from "./fixtures.js";

function clock(start = 0) {
  let time = start;
  return {
    now: () => new Date(time),
    pass: (ms: number) => {
      time += ms;
    },
  };
}

describe("createYourFace", () => {
  const saved: string[] = [];
  const save = async (_file: string, text: string) => {
    saved.push(text);
  };

  it("is ready after three samples a minute or more apart", () => {
    const time = clock();
    const face = createYourFace({ file: "face.json", now: time.now, save });
    expect(face.ready()).toBe(false);
    expect(face.isYou(faceOf(1))).toBe(false);
    expect(face.learn(faceOf(1)).note).toBe("learning your face (1 of 3 samples)");
    expect(face.learn(faceOf(1, 0.1)).learned).toBe(false);
    time.pass(60_000);
    face.learn(faceOf(1, 0.1));
    time.pass(60_000);
    expect(face.learn(faceOf(1, 0.2)).note).toMatch(/^learned your face:/);
    expect(face.ready()).toBe(true);
    expect(face.isYou(faceOf(1, 0.3))).toBe(true);
    expect(face.isYou(faceOf(2))).toBe(false);
    expect(face.score(faceOf(2))).toBeLessThan(faceThreshold);
  });

  it("won't learn someone else's face once it knows the user's", () => {
    const time = clock();
    const face = createYourFace({ file: "face.json", now: time.now, save });
    for (let i = 0; i < 3; i++) {
      face.learn(faceOf(1));
      time.pass(60_000);
    }
    const other = face.learn(faceOf(2));
    expect(other.learned).toBe(false);
    expect(other.note).toContain("it isn't yours");
    expect(face.samples()).toBe(3);
  });

  it("drops a face that was someone else's while it was still learning", () => {
    const time = clock();
    const face = createYourFace({ file: "face.json", now: time.now, save });
    for (const who of [1, 2, 1, 1]) {
      face.learn(faceOf(who));
      time.pass(60_000);
    }
    expect(face.samples()).toBe(3);
    expect(face.isYou(faceOf(1))).toBe(true);
    expect(face.isYou(faceOf(2))).toBe(false);
  });

  it("learns the face in a lesson of a few seconds, in place of what it learned before", () => {
    const time = clock();
    // Learned by chance from someone else at the desk.
    const samples = [0, 1, 2].map((i) => ({ embedding: faceOf(2), at: new Date(i).toISOString() }));
    const face = createYourFace({ file: "face.json", now: time.now, samples, save });
    const lesson = face.lesson();
    expect(lesson.see(faceOf(1))).toBe("Seen 1 of 5.");
    // The same moment again adds nothing.
    expect(lesson.see(faceOf(1))).toBe("Seen 1 of 5.");
    for (let i = 2; i <= 5; i++) {
      time.pass(500);
      expect(lesson.see(faceOf(1, i / 20))).toBe(`Seen ${i} of 5.`);
    }
    expect(face.isYou(faceOf(2))).toBe(true);
    expect(lesson.progress()).toEqual({ samples: 5, needed: 5, done: true });
    expect(lesson.keep()).toBe(true);
    expect(face.samples()).toBe(5);
    expect(face.isYou(faceOf(1))).toBe(true);
    expect(face.isYou(faceOf(2))).toBe(false);
  });

  it("doesn't count a face unlike the others in a lesson, and keeps nothing unfinished", () => {
    const time = clock();
    const face = createYourFace({ file: "face.json", now: time.now, save });
    const lesson = face.lesson();
    for (const who of [1, 1]) {
      lesson.see(faceOf(who));
      time.pass(500);
    }
    expect(lesson.see(faceOf(3))).toBe(
      "One of those faces didn't look like the others, so it didn't count.",
    );
    expect(lesson.progress().samples).toBe(2);
    expect(lesson.keep()).toBe(false);
    expect(face.samples()).toBe(0);
  });

  it("starts from samples learned before", () => {
    const samples = [0, 1, 2].map((i) => ({ embedding: faceOf(5), at: new Date(i).toISOString() }));
    const face = createYourFace({ file: "face.json", samples, save });
    expect(face.ready()).toBe(true);
    expect(face.isYou(faceOf(5))).toBe(true);
  });
});

describe("unlearnable", () => {
  it("learns only from a face close enough to tell and head on", () => {
    const embedding = faceOf(1);
    expect(unlearnable({ size: 120, turn: 0.1, embedding })).toBeUndefined();
    expect(unlearnable({ size: 60, turn: 0, embedding })).toBe("small");
    expect(unlearnable({ size: 120, turn: 0 })).toBe("small");
    expect(unlearnable({ size: 120, turn: -0.4, embedding })).toBe("turned");
  });
});

describe("your-face.json", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-face-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps the samples for the next run, readable only by the user", async () => {
    const file = join(dir, "your-face.json");
    const face = createYourFace({ file });
    face.learn(faceOf(3));
    await expect.poll(() => loadFaceSamples(file)).toHaveLength(1);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, "utf8")).model).toBe("face-embedder-sface");
  });

  it("ignores a missing or unreadable file", async () => {
    expect(await loadFaceSamples(join(dir, "missing.json"))).toEqual([]);
  });

  it("tells how far Varys got, for the doctor", async () => {
    const file = join(dir, "your-face.json");
    expect(await faceProgress(file)).toEqual({ samples: 0, needed: 3, ready: false });
    const face = createYourFace({ file });
    face.learn(faceOf(3));
    await expect.poll(() => faceProgress(file)).toEqual({ samples: 1, needed: 3, ready: false });
  });
});
