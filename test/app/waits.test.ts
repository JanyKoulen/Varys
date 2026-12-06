import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWaits, type WaitsParts } from "../../src/app/waits.js";
import type { VarysEvent } from "../../src/core/events.js";
import type { Routine } from "../../src/routines/routine.js";

describe("waits", () => {
  let folder: string;
  let file: string;
  let clock: number;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-waits-"));
    file = join(folder, "waits.json");
    clock = 0;
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  function waitsFor(
    said: string[] = [],
    lines: string[] = [],
    acted: { routine: Routine; event: VarysEvent; about: string }[] = [],
  ) {
    return createWaits(partsFor(said, lines, acted));
  }

  function partsFor(
    said: string[],
    lines: string[],
    acted: { routine: Routine; event: VarysEvent; about: string }[] = [],
  ): WaitsParts {
    return {
      agents: { get: () => undefined },
      deliverTo: async () => ({ sent: true }),
      speak: async (text) => {
        said.push(text);
      },
      act: async (routine, event, about) => {
        acted.push({ routine, event, about });
      },
      describe: () => "heard a doorbell",
      nameOf: (id) => id,
      clock: () => "18:00:00",
      log: (line) => lines.push(line),
      now: () => clock,
      file,
    };
  }

  const doorbell = {
    type: "custom" as const,
    name: "doorbell",
    source: "microphone",
    deviceId: "home",
    at: new Date(0).toISOString(),
  };

  it("keeps waiting for what it waited for before Varys restarted", async () => {
    const before = waitsFor();
    await before.when({ event: "doorbell", say: "Someone's at the door.", by: "Claude" });
    await before.saved();
    expect((await stat(file)).mode & 0o777).toBe(0o600);

    const said: string[] = [];
    const lines: string[] = [];
    const after = waitsFor(said, lines);
    expect(after.events()).toEqual(["doorbell"]);
    expect(lines).toEqual(["still waiting for doorbell for Claude, as before Varys restarted"]);
    after.happened(doorbell);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(said).toEqual(["Someone's at the door."]);

    // Kept once: it isn't waited for again after another restart.
    await after.saved();
    expect(waitsFor().events()).toEqual([]);
  });

  it("waits in a place given by its name, as now shows it, or by its id", async () => {
    const waits = createWaits({
      ...{
        agents: { get: () => undefined },
        deliverTo: async () => ({ sent: true }),
        speak: async () => {},
        act: async () => {},
        describe: () => "heard a doorbell",
        nameOf: (id: string) => id,
        clock: () => "18:00:00",
        log: () => {},
        now: () => clock,
        file,
      },
      places: { list: () => [{ id: "living-room", name: "Living room" }] as never },
    });
    expect(
      (await waits.when({ event: "doorbell", place: "Living room", say: "Door." })).place,
    ).toBe("living-room");
    expect(
      (await waits.when({ event: "doorbell", place: "living-room", say: "Door." })).place,
    ).toBe("living-room");
    await expect(waits.when({ event: "doorbell", place: "Garage", say: "Door." })).rejects.toThrow(
      "There is no place called Garage; there is living-room.",
    );
    await waits.saved();
  });

  it("watches for someone the user named arriving", async () => {
    const lines: string[] = [];
    const waits = createWaits({ ...partsFor([], lines), people: () => ["Åsa"] });
    expect(await waits.when({ event: "asa_arrived", say: "Åsa is here." })).toMatchObject({
      lookout: "watching for Åsa",
    });
    expect(lines).toContain("waiting for asa_arrived (watching for Åsa) for a script, up to 12 h");
    expect((await waits.when({ event: "ben_arrived", say: "Ben." })).lookout).toBeUndefined();
    await waits.saved();
  });

  it("drops waits whose time ran out while Varys was stopped", async () => {
    const before = waitsFor();
    await before.when({ event: "doorbell", say: "Door.", by: "Claude", withinMs: 60_000 });
    await before.saved();
    clock += 60_000;
    expect(waitsFor().events()).toEqual([]);
  });

  it("starts with no waits from a file it can't read", async () => {
    await writeFile(file, "{ not json");
    const lines: string[] = [];
    expect(waitsFor([], lines).events()).toEqual([]);
    expect(lines[0]).toMatch(/^couldn't read the waits from before, so they are dropped: /);
    // And writes a good one again.
    const waits = waitsFor();
    await waits.when({ event: "doorbell", say: "Door.", by: "Claude" });
    await waits.saved();
    expect(JSON.parse(await readFile(file, "utf8"))).toHaveLength(1);
  });

  it("runs what it was asked to do then, once, with the user's own tools, even after a restart", async () => {
    const before = waitsFor();
    await before.when({
      event: "doorbell",
      place: "hall",
      say: "Someone's at the door.",
      action: "Text Anna that the door is open.",
      by: "Claude",
    });
    await before.saved();

    const said: string[] = [];
    const acted: { routine: Routine; event: VarysEvent; about: string }[] = [];
    const after = waitsFor(said, [], acted);
    const inHall = { ...doorbell, deviceId: "hall" };
    after.happened(inHall);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The run says the line itself, as its greeting, so its agent knows it was said.
    expect(said).toEqual([]);
    expect(acted).toHaveLength(1);
    const { routine, event, about } = acted[0] as (typeof acted)[number];
    expect(event).toBe(inHall);
    expect(about).toBe("what Claude asked Varys to do when doorbell happens");
    expect(routine).toMatchObject({
      trigger: { on: "event", event: "doorbell" },
      tools: [{ kind: "user" }],
      attachFrame: {},
      place: "hall",
      greeting: "Someone's at the door.",
      cooldownMs: 0,
      enabled: true,
    });
    expect(routine.name).toMatch(/^when-doorbell-/);
    expect(routine.instructions).toBe(
      "Earlier, Claude asked Varys to do this once when doorbell happens, and it just did:\nText Anna that the door is open.",
    );

    after.happened(inHall);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(acted).toHaveLength(1);
    await after.saved();
  });

  it("waits for someone coming in to act as a routine on person_entered would", async () => {
    const acted: { routine: Routine; event: VarysEvent; about: string }[] = [];
    const waits = waitsFor([], [], acted);
    await waits.when({ event: "person_entered", action: "Turn on the desk lamp." });
    waits.happened({ type: "person_entered", deviceId: "desk", at: new Date(0).toISOString() });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(acted[0]?.routine.trigger).toEqual({ on: "person_entered" });
    expect(acted[0]?.routine.greeting).toBeUndefined();
    await waits.saved();
  });
});
