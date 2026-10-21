import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { localDate, openUsageLog, USAGE_DAYS } from "../../src/server/usage.js";

describe("token use", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-usage-"));
    file = join(dir, "usage.json");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const day = (date: number, hour = 9) => new Date(2026, 9, date, hour);
  const tokens = (inputTokens: number) => ({ inputTokens, cachedTokens: 10, outputTokens: 5 });

  it("adds up runs and tokens per agent per day, newest day first", async () => {
    const usage = await openUsageLog(file);
    let changes = 0;
    usage.onChange(() => {
      changes += 1;
    });
    usage.record("claude-code", tokens(100), day(20));
    usage.record("claude-code", tokens(50), day(21, 8));
    usage.record("claude-code", undefined, day(21, 9));
    usage.record("codex", tokens(7), day(21, 10));

    expect(usage.days()).toEqual([
      {
        date: "2026-10-21",
        agents: [
          { agent: "claude-code", runs: 2, inputTokens: 50, cachedTokens: 10, outputTokens: 5 },
          { agent: "codex", runs: 1, inputTokens: 7, cachedTokens: 10, outputTokens: 5 },
        ],
      },
      {
        date: "2026-10-20",
        agents: [
          { agent: "claude-code", runs: 1, inputTokens: 100, cachedTokens: 10, outputTokens: 5 },
        ],
      },
    ]);
    expect(changes).toBe(4);
    await usage.flush();
  });

  it("keeps the counts across restarts and forgets old days", async () => {
    const first = await openUsageLog(file);
    for (let date = 1; date <= USAGE_DAYS + 2; date++) first.record("codex", tokens(1), day(date));
    await first.flush();

    const second = await openUsageLog(file);
    const dates = second.days().map((entry) => entry.date);
    expect(dates).toHaveLength(USAGE_DAYS);
    expect(dates[0]).toBe(localDate(day(USAGE_DAYS + 2)));
    expect(JSON.parse(await readFile(file, "utf8")).version).toBe(1);
  });

  it("starts again from an unreadable file", async () => {
    await writeFile(file, "not json");
    const usage = await openUsageLog(file);
    expect(usage.days()).toEqual([]);
  });
});
