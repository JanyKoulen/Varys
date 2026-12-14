import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  dot,
  loadSamples,
  meanDirection,
  samplesKeeper,
  samplesText,
  saveSamplesFile,
  unitLength,
} from "../../src/core/embeddings.js";

describe("embeddings", () => {
  let dir: string;
  const sample = z.object({ embedding: z.array(z.number()).length(2) });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-embeddings-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps a file written in order, the last write last, and goes on after a failed one", async () => {
    const written: string[] = [];
    const failed: unknown[] = [];
    let first = true;
    const keep = samplesKeeper(
      "file.json",
      async (_file, text) => {
        // The first write is the slowest, and fails.
        if (first) {
          first = false;
          await new Promise((resolve) => setTimeout(resolve, 20));
          throw new Error("disk full");
        }
        written.push(text);
      },
      (error) => failed.push(error),
    );
    keep("one");
    keep("two");
    keep("three");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(written).toEqual(["two", "three"]);
    expect(failed).toHaveLength(1);
  });

  it("reads back a list kept under another name, such as people", async () => {
    const file = join(dir, "people.json");
    const person = z.object({ name: z.string() });
    await writeFile(file, samplesText("m", [{ name: "Anna" }, { name: 3 }], "people"));
    expect(await loadSamples(file, "m", person, "people")).toEqual([{ name: "Anna" }]);
    expect(await loadSamples(file, "m", person)).toEqual([]);
  });

  it("scales vectors to unit length, leaving all zeros alone", () => {
    expect(unitLength([3, 4])).toEqual([0.6, 0.8]);
    expect(unitLength(new Float32Array([0, 2]))).toEqual([0, 1]);
    expect(unitLength([0, 0])).toEqual([0, 0]);
    expect(dot([0.6, 0.8], [0.6, 0.8])).toBeCloseTo(1);
  });

  it("averages samples into one direction", () => {
    expect(meanDirection([])).toEqual([]);
    const mean = meanDirection([{ embedding: [1, 0] }, { embedding: [0, 1] }]);
    expect(mean[0]).toBeCloseTo(Math.SQRT1_2);
    expect(mean[1]).toBeCloseTo(Math.SQRT1_2);
  });

  it("reads back what it saved, leaving out samples that don't fit", async () => {
    const file = join(dir, "deeper", "samples.json");
    await saveSamplesFile(file, samplesText("m1", [{ embedding: [1, 0] }, { embedding: [1] }]));
    expect(await loadSamples(file, "m1", sample)).toEqual([{ embedding: [1, 0] }]);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("reads nothing from another model, a broken file or no file", async () => {
    const file = join(dir, "samples.json");
    await saveSamplesFile(file, samplesText("m1", [{ embedding: [1, 0] }]));
    expect(await loadSamples(file, "m2", sample)).toEqual([]);
    await writeFile(file, "{ not json");
    expect(await loadSamples(file, "m1", sample)).toEqual([]);
    expect(await loadSamples(join(dir, "missing.json"), "m1", sample)).toEqual([]);
  });
});
