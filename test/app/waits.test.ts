import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWaits, type WaitsParts } from "../../src/app/waits.js";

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

  function waitsFor(said: string[] = [], lines: string[] = []) {
    const parts: WaitsParts = {
      agents: { get: () => undefined },
      deliverTo: async () => ({ sent: true }),
      speak: async (text) => {
        said.push(text);
      },
      describe: () => "heard a doorbell",
      nameOf: (id) => id,
      clock: () => "18:00:00",
      log: (line) => lines.push(line),
      now: () => clock,
      file,
    };
    return createWaits(parts);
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
});
