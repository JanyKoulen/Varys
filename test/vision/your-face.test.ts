import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createYourFace, faceThreshold, loadFaceSamples } from "../../src/vision/your-face.js";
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

  it("starts from samples learned before", () => {
    const samples = [0, 1, 2].map((i) => ({ embedding: faceOf(5), at: new Date(i).toISOString() }));
    const face = createYourFace({ file: "face.json", samples, save });
    expect(face.ready()).toBe(true);
    expect(face.isYou(faceOf(5))).toBe(true);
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
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, "utf8")).model).toBe("face-embedder-sface");
  });

  it("ignores a missing or unreadable file", async () => {
    expect(await loadFaceSamples(join(dir, "missing.json"))).toEqual([]);
  });
});
