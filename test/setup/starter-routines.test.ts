import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseRoutine } from "../../src/routines/routine.js";
import {
  applyStarters,
  readStarters,
  starterRoutine,
  starterRoutines,
  tickedStarters,
  withEnabled,
} from "../../src/setup/starter-routines.js";

describe("starter routines", () => {
  it.each(starterRoutines.map((starter) => [starter.name, starter] as const))(
    "%s is a valid routine",
    (name, starter) => {
      const result = parseRoutine(name, starter.text);
      expect(result.ok ? [] : result.errors).toEqual([]);
      for (const former of starter.former ?? []) expect(parseRoutine(name, former).ok).toBe(true);
    },
  );

  it("is on by default only for telling the user when an agent finishes or needs them", () => {
    expect(starterRoutines.filter((starter) => starter.byDefault).map(({ name }) => name)).toEqual([
      "agent-done",
    ]);
  });

  it("greets when the user sits down, without naming an app", () => {
    const walkIn = parseRoutine("walk-in", starterRoutine("walk-in").text);
    expect(walkIn.ok && walkIn.routine.trigger.on).toBe("person_entered");
    expect(walkIn.ok && walkIn.routine.greeting).toBe("Welcome back");
    expect(walkIn.ok && walkIn.routine.tools).toEqual([{ kind: "user" }]);
    for (const starter of starterRoutines) {
      expect(starter.text).not.toMatch(/gmail|google|outlook|github|slack/i);
    }
  });

  it("checks for new email every half hour and has the brief read where the user left off", () => {
    const email = parseRoutine("email", starterRoutine("email").text);
    expect(email.ok && email.routine.trigger).toEqual({
      on: "schedule",
      schedule: { every: 30 * 60_000 },
    });
    expect(starterRoutine("leave").text).toContain("memory/left-off.md");
    expect(starterRoutine("morning-brief").text).toContain("memory/left-off.md");
  });
});

describe("withEnabled", () => {
  const text = "---\non: person_left\n---\nBye.\n";

  it("pauses with enabled: false and resumes by taking the line out", () => {
    const paused = withEnabled(text, false);
    expect(paused).toBe("---\non: person_left\nenabled: false\n---\nBye.\n");
    expect(withEnabled(paused, true)).toBe(text);
    expect(withEnabled(paused, false)).toBe(paused);
  });

  it("replaces an enabled line that is there", () => {
    expect(withEnabled("---\nenabled: true\non: person_left\n---\nBye.\n", false)).toBe(
      "---\non: person_left\nenabled: false\n---\nBye.\n",
    );
  });

  it("leaves a file without front matter alone", () => {
    expect(withEnabled("Bye.\n", false)).toBe("Bye.\n");
  });
});

describe("applying the starters the user picked", () => {
  let folder: string;

  beforeEach(async () => {
    folder = join(await mkdtemp(join(tmpdir(), "varys-starters-")), "routines");
    await mkdir(folder);
  });

  afterEach(async () => {
    await rm(join(folder, ".."), { recursive: true, force: true });
  });

  const file = (name: string) => readFile(join(folder, `${name}.md`), "utf8");

  it("ticks the default ones while there are no routines, then the ones that are on", async () => {
    expect(await tickedStarters(folder)).toEqual(["agent-done"]);
    await writeFile(join(folder, "mine.md"), "---\non: person_left\n---\nBye.\n");
    expect(await tickedStarters(folder)).toEqual([]);
    await applyStarters(folder, ["email"]);
    expect(await tickedStarters(folder)).toEqual(["email"]);
  });

  it("writes the picked ones and nothing else", async () => {
    const changes = await applyStarters(folder, ["agent-done", "email"]);
    expect([...changes].map(([starter, change]) => [starter.name, change])).toEqual([
      ["agent-done", "added"],
      ["email", "added"],
    ]);
    expect((await readdir(folder)).sort()).toEqual(["agent-done.md", "email.md"]);
    expect(await file("email")).toBe(starterRoutine("email").text);
  });

  it("removes one setup wrote and the user left out, but pauses one they changed", async () => {
    await applyStarters(folder, ["agent-done", "email"]);
    const changed = starterRoutine("email").text.replace("30 minutes", "half hour");
    await writeFile(join(folder, "email.md"), changed);

    const changes = await applyStarters(folder, []);

    expect(changes.get(starterRoutine("agent-done"))).toBe("removed");
    expect(changes.get(starterRoutine("email"))).toBe("paused");
    expect(await readdir(folder)).toEqual(["email.md"]);
    expect(await file("email")).toBe(withEnabled(changed, false));
    expect(
      (await readStarters(folder)).find(({ starter }) => starter.name === "email"),
    ).toMatchObject({ on: false, untouched: false });

    expect((await applyStarters(folder, ["email"])).get(starterRoutine("email"))).toBe("resumed");
    expect(await file("email")).toBe(changed);
  });

  it("brings the old silent walk-in up to date when picked, and removes it when not", async () => {
    const [first = ""] = starterRoutine("walk-in").former ?? [];
    await writeFile(join(folder, "walk-in.md"), first);
    expect(await tickedStarters(folder)).toEqual(["walk-in"]);

    expect((await applyStarters(folder, ["walk-in"])).get(starterRoutine("walk-in"))).toBe(
      "updated",
    );
    expect(await file("walk-in")).toBe(starterRoutine("walk-in").text);

    await writeFile(join(folder, "walk-in.md"), first);
    expect((await applyStarters(folder, [])).get(starterRoutine("walk-in"))).toBe("removed");
    expect(await readdir(folder)).toEqual([]);
  });

  it("changes nothing when the picks match what is there", async () => {
    await applyStarters(folder, ["leave"]);
    expect((await applyStarters(folder, ["leave"])).size).toBe(0);
  });
});
