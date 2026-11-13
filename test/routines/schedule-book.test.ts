import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createScheduleBook } from "../../src/routines/schedule-book.js";

describe("schedule book", () => {
  let folder: string;
  let file: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-schedule-book-"));
    file = join(folder, "schedule.json");
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("keeps when each routine last ran for the next start, readable only by the user", async () => {
    const at = new Date("2026-11-13T08:30:00.000Z");
    createScheduleBook({ file }).ran("plants", at);
    expect(createScheduleBook({ file }).lastRun("plants")).toEqual(at);
    expect(createScheduleBook({ file }).lastRun("other")).toBeUndefined();
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      lastRuns: { plants: "2026-11-13T08:30:00.000Z" },
    });
  });

  it("starts empty when the file is missing or broken", async () => {
    expect(createScheduleBook({ file }).lastRun("plants")).toBeUndefined();
    await writeFile(file, "{ not json");
    expect(createScheduleBook({ file }).lastRun("plants")).toBeUndefined();
    await writeFile(file, JSON.stringify({ lastRuns: { plants: "yesterday" } }));
    expect(createScheduleBook({ file }).lastRun("plants")).toBeUndefined();
  });

  it("warns instead of throwing when the file can't be written", () => {
    const warnings: string[] = [];
    const book = createScheduleBook({
      file: join(folder, "missing", "schedule.json"),
      warn: (line) => warnings.push(line),
    });
    book.ran("plants", new Date());
    expect(book.lastRun("plants")).toBeDefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^could not save when schedules last ran/);
  });
});
