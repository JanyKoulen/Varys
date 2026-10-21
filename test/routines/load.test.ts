import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRoutines } from "../../src/routines/load.js";

describe("loadRoutines", () => {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-routines-"));
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("loads valid routines and reports invalid ones", async () => {
    await writeFile(join(folder, "walk-in.md"), "---\non: person_entered\n---\nGreet me.\n");
    await writeFile(join(folder, "broken.md"), "---\non: Nothing here\n---\nBody\n");
    await writeFile(join(folder, "notes.txt"), "not a routine");

    const loaded = await loadRoutines(folder);
    expect(loaded.routines.map((routine) => routine.name)).toEqual(["walk-in"]);
    expect(loaded.problems).toHaveLength(1);
    expect(loaded.problems[0]?.file).toBe("broken.md");
  });

  it("treats a missing folder as no routines", async () => {
    expect(await loadRoutines(join(folder, "missing"))).toEqual({ routines: [], problems: [] });
  });
});
