import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markStepDone, stepDone } from "../../src/cli/login-state.js";
import { entranceRoutine } from "../../src/cli/starter-routines.js";
import { addFastModel } from "../../src/routines/fast-model.js";

describe("addFastModel", () => {
  let folder: string;
  let file: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-fast-model-"));
    file = join(folder, "walk-in.md");
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  const older = entranceRoutine.replace("model: haiku\n", "");

  it("adds the line to a walk-in that names no model, keeping the rest", async () => {
    await writeFile(file, older);
    expect(await addFastModel(file)).toBe(true);
    const text = await readFile(file, "utf8");
    expect(text).toContain("tools:\n  - read\nmodel: haiku\n---\n");
    expect(text.replace("model: haiku\n", "")).toBe(older);
    expect(await addFastModel(file)).toBe(false);
  });

  it("keeps Windows line endings", async () => {
    await writeFile(file, older.replaceAll("\n", "\r\n"));
    expect(await addFastModel(file)).toBe(true);
    expect(await readFile(file, "utf8")).toContain("\r\nmodel: haiku\r\n---\r\n");
  });

  it("leaves files alone that set a model, another agent or another trigger", async () => {
    const cases = [
      older.replace("cooldown: 30m", "cooldown: 30m\nmodel: sonnet"),
      older.replace("cooldown: 30m", "cooldown: 30m\nagent: codex"),
      older.replace("on: person_entered", "on: person_left"),
      "no front matter here\n",
    ];
    for (const text of cases) {
      await writeFile(file, text);
      expect(await addFastModel(file)).toBe(false);
      expect(await readFile(file, "utf8")).toBe(text);
    }
    expect(await addFastModel(join(folder, "missing.md"))).toBe(false);
  });
});

describe("one-time steps", () => {
  it("remembers a step next to the other state", async () => {
    const folder = await mkdtemp(join(tmpdir(), "varys-steps-"));
    const state = join(folder, "state.json");
    await writeFile(state, JSON.stringify({ loginNeeded: { codex: "x" } }));
    expect(await stepDone(state, "walk-in-haiku")).toBe(false);
    await markStepDone(state, "walk-in-haiku");
    await markStepDone(state, "walk-in-haiku");
    expect(await stepDone(state, "walk-in-haiku")).toBe(true);
    expect(JSON.parse(await readFile(state, "utf8"))).toEqual({
      loginNeeded: { codex: "x" },
      done: ["walk-in-haiku"],
    });
    await rm(folder, { recursive: true, force: true });
  });
});
