import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

  it("reports a file it can't use and still loads the rest, in file-name order", async () => {
    await writeFile(join(folder, "b-walk-in.md"), "---\non: person_entered\n---\nGreet me.\n");
    await writeFile(join(folder, "a-leave.md"), "---\non: person_left\n---\nSay bye.\n");
    await mkdir(join(folder, "folder.md"));
    await writeFile(join(folder, "huge.md"), `---\non: person_left\n---\n${"x".repeat(70_000)}`);
    const loaded = await loadRoutines(folder);
    expect(loaded.routines.map((routine) => routine.name)).toEqual(["a-leave", "b-walk-in"]);
    expect(loaded.problems).toEqual([
      { file: "folder.md", errors: ["is a folder, not a file"] },
      { file: "huge.md", errors: ["is 69 KB; a routine fits in 64 KB"] },
    ]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a file it isn't allowed to read",
    async () => {
      const file = join(folder, "secret.md");
      await writeFile(file, "---\non: person_left\n---\nSay bye.\n");
      await chmod(file, 0o000);
      expect((await loadRoutines(folder)).problems).toEqual([
        { file: "secret.md", errors: ["can't be read: permission denied"] },
      ]);
    },
  );

  it("skips hidden files, such as the ._ copies macOS leaves on some drives", async () => {
    await writeFile(join(folder, "._walk-in.md"), "\u0000\u0005binary");
    await writeFile(join(folder, ".draft.md"), "---\non: person_left\n---\nSay bye.\n");
    expect(await loadRoutines(folder)).toEqual({ routines: [], problems: [] });
  });

  it("treats a missing folder as no routines", async () => {
    expect(await loadRoutines(join(folder, "missing"))).toEqual({ routines: [], problems: [] });
  });
});
