import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  arrivalEvent,
  createArrivals,
  createPeople,
  loadPeople,
  maxPeople,
} from "../../src/vision/people.js";
import { faceOf } from "./fixtures.js";

/** The test's clock, which each look at the camera moves on. */
let time = 0;
const now = () => new Date(time);

/** Learns `name`'s face from five looks at person `who`. */
function teach(people: ReturnType<typeof createPeople>, name: string, who: number) {
  const lesson = people.lesson(name);
  for (let i = 0; i < 5; i++) {
    lesson.see(faceOf(who, i * 0.05));
    time += 600;
  }
  return lesson.keep();
}

describe("createPeople", () => {
  const saved: string[] = [];
  const save = async (_file: string, text: string) => {
    saved.push(text);
  };

  it("knows someone the user named once a lesson is kept", () => {
    const people = createPeople({ file: "people.json", now, save });
    const lesson = people.lesson("Anna");
    lesson.see(faceOf(2));
    expect(lesson.keep()).toBe(false);
    expect(people.match(faceOf(2))).toBeUndefined();
    expect(teach(people, "Anna", 2)).toBe(true);
    expect(people.names()).toEqual(["Anna"]);
    expect(people.match(faceOf(2, 0.2))).toMatchObject({ name: "Anna" });
    expect(people.match(faceOf(3))).toBeUndefined();
    expect(people.find("anna")).toBe("Anna");
  });

  it("learns and finds someone whose name is in another script", () => {
    const people = createPeople({ file: "people.json", now, save });
    expect(teach(people, "李娜", 4)).toBe(true);
    expect(people.find("李娜")).toBe("李娜");
    expect(people.match(faceOf(4))?.name).toBe("李娜");
    expect(people.forget("李娜")).toBe(true);
  });

  it("names the one a face is most like", () => {
    const people = createPeople({ file: "people.json", now, save });
    teach(people, "Anna", 2);
    teach(people, "Ben", 3);
    const mostlyBen = faceOf(3);
    mostlyBen[2] = 0.6;
    expect(people.match(mostlyBen)?.name).toBe("Ben");
  });

  it("replaces a name learned again, and forgets one when asked", () => {
    const people = createPeople({ file: "people.json", now, save });
    teach(people, "Anna", 2);
    teach(people, "anna", 4);
    expect(people.names()).toEqual(["anna"]);
    expect(people.match(faceOf(2))).toBeUndefined();
    expect(people.match(faceOf(4))?.name).toBe("anna");
    expect(people.forget("ANNA")).toBe(true);
    expect(people.forget("Anna")).toBe(false);
    expect(people.names()).toEqual([]);
  });

  it(`remembers at most ${maxPeople} people`, () => {
    const people = createPeople({ file: "people.json", now, save });
    const names = Array.from({ length: maxPeople }, (_, i) => `Guest ${i}`);
    for (const name of names) teach(people, name, 5);
    expect(() => people.lesson("Zed")).toThrow(`already remembers ${maxPeople} people's faces`);
    // Someone it knows can still be learned again.
    expect(() => people.lesson(names[0] ?? "")).not.toThrow();
  });
});

describe("people.json", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-people-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("keeps the faces as numbers only the user can read, and reads them back", async () => {
    const file = join(home, "people.json");
    const people = createPeople({ file, now });
    teach(people, "Åsa", 2);
    await expect.poll(() => readFile(file, "utf8").catch(() => "")).toContain("Åsa");
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    const stored = await loadPeople(file);
    expect(stored.map((person) => [person.name, person.samples.length])).toEqual([["Åsa", 5]]);
    expect(createPeople({ file, people: stored }).match(faceOf(2))?.name).toBe("Åsa");
    people.forget("Åsa");
    await expect.poll(async () => (await loadPeople(file)).length).toBe(0);
  });

  it("leaves out what doesn't fit, and has nobody for a file of another model", async () => {
    const file = join(home, "people.json");
    const sample = { embedding: faceOf(2), at: "2026-01-01T00:00:00.000Z" };
    await writeFile(
      file,
      JSON.stringify({
        model: "face-embedder-sface",
        people: [{ name: "Anna", samples: [sample] }, { name: "", samples: [sample] }, 3],
      }),
    );
    expect((await loadPeople(file)).map((person) => person.name)).toEqual(["Anna"]);
    await writeFile(file, JSON.stringify({ model: "other", people: [] }));
    expect(await loadPeople(file)).toEqual([]);
    expect(await loadPeople(join(home, "missing.json"))).toEqual([]);
  });
});

describe("createArrivals", () => {
  const anna = { name: "Anna", score: 0.82, learnedAt: -86_400_000 };

  it("says someone arrived once two frames close together recognise them", () => {
    const arrivals = createArrivals();
    expect(arrivals.observe("hall", [anna], 0)).toEqual([]);
    // Too long after: one stray frame each time isn't Anna.
    expect(arrivals.observe("hall", [anna], 20_000)).toEqual([]);
    expect(arrivals.observe("hall", [anna], 21_000)).toEqual([anna]);
    // Still there, or back within ten minutes: no new arrival.
    expect(arrivals.observe("hall", [anna], 22_000)).toEqual([]);
    expect(arrivals.observe("hall", [anna], 22_000 + 9 * 60_000)).toEqual([]);
    // In another place, she arrives there.
    arrivals.observe("kitchen", [anna], 30_000);
    expect(arrivals.observe("kitchen", [anna], 31_000)).toEqual([anna]);
    // Gone ten minutes or more, she arrives again.
    const later = 22_000 + 20 * 60_000;
    arrivals.observe("hall", [anna], later);
    expect(arrivals.observe("hall", [anna], later + 1000)).toEqual([anna]);
  });

  it("doesn't say someone just learned arrived: they are already in front of the camera", () => {
    const arrivals = createArrivals();
    const learned = { ...anna, learnedAt: 0 };
    arrivals.observe("hall", [learned], 1000);
    expect(arrivals.observe("hall", [learned], 2000)).toEqual([]);
  });

  it("makes the event routines and waits pick up", () => {
    expect(arrivalEvent({ name: "Åsa", score: 0.816, learnedAt: 0 }, "hall", 0)).toEqual({
      type: "custom",
      name: "asa_arrived",
      source: "camera",
      deviceId: "hall",
      data: "Åsa, 82% sure",
      at: "1970-01-01T00:00:00.000Z",
    });
  });
});
