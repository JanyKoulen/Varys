import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { varysPaths } from "../../src/core/paths.js";
import { createDayBook, dayBookFile } from "../../src/memory/day-session.js";

describe("day book", () => {
  let folder: string;
  let file: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-day-"));
    file = join(folder, "day-session.json");
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("counts talking past midnight as the same day, until the morning", () => {
    const book = createDayBook({ file });
    const evening = new Date(2026, 10, 11, 22, 0).getTime();
    const lateNight = new Date(2026, 10, 12, 3, 59).getTime();
    const morning = new Date(2026, 10, 12, 4, 0).getTime();
    expect(book.dayOf(evening)).toBe("2026-11-11");
    expect(book.dayOf(lateNight)).toBe("2026-11-11");
    expect(book.dayOf(morning)).toBe("2026-11-12");
    expect(book.endOf(evening)).toBe(morning);
    expect(book.endOf(lateNight)).toBe(morning);

    const early = createDayBook({ file, startHour: 0 });
    expect(early.dayOf(lateNight)).toBe("2026-11-12");
  });

  it("keeps today's conversation in a private file and reads it back", async () => {
    const book = createDayBook({ file });
    expect(book.saved()).toBeUndefined();
    book.save({ day: "2026-11-11", agent: "claude-code", sessionId: "s-1", briefTurns: 2 });
    expect(book.saved()).toEqual({
      day: "2026-11-11",
      agent: "claude-code",
      sessionId: "s-1",
      briefTurns: 2,
    });
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ sessionId: "s-1" });
  });

  it("ignores a file it can't use, and says when it can't write one", async () => {
    await writeFile(file, "not json");
    expect(createDayBook({ file }).saved()).toBeUndefined();
    await writeFile(file, JSON.stringify({ day: "2026-11-11", sessionId: "s-1" }));
    expect(createDayBook({ file }).saved()).toBeUndefined();

    const warnings: string[] = [];
    const nowhere = createDayBook({
      file: join(folder, "missing", "day-session.json"),
      warn: (line) => warnings.push(line),
    });
    nowhere.save({ day: "2026-11-11", agent: "codex", sessionId: "t-1" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("could not save today's conversation");
  });

  it("lives with Varys's own data, out of the general folder", () => {
    const paths = varysPaths({ VARYS_HOME: folder });
    expect(dayBookFile(paths)).toBe(join(folder, "day-session.json"));
  });
});

// Berlin's clock jumps from 02:00 to 03:00 on 28 Mar 2027 and back from 03:00 to 02:00 on
// 31 Oct 2027. Node reads TZ again whenever it changes.
describe("day book across clock changes", () => {
  const zone = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = "Europe/Berlin";
  });
  afterAll(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const book = createDayBook({ file: join(tmpdir(), "varys-no-day-session.json") });
  const at = (iso: string) => new Date(iso).getTime();

  it("starts the day at 04:00 on the clock when it jumps forward overnight", () => {
    expect(book.dayOf(at("2027-03-28T01:30:00Z"))).toBe("2027-03-27"); // 03:30
    expect(book.dayOf(at("2027-03-28T02:00:00Z"))).toBe("2027-03-28"); // 04:00
    expect(book.endOf(at("2027-03-28T01:30:00Z"))).toBe(at("2027-03-28T02:00:00Z"));
  });

  it("starts the day at 04:00 on the clock when it goes back overnight", () => {
    expect(book.dayOf(at("2027-10-31T02:30:00Z"))).toBe("2027-10-30"); // 03:30
    expect(book.dayOf(at("2027-10-31T03:00:00Z"))).toBe("2027-10-31"); // 04:00
    expect(book.endOf(at("2027-10-31T02:30:00Z"))).toBe(at("2027-10-31T03:00:00Z"));
  });
});
