import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTraceFile, lastConversation } from "../../src/cli/trace-file.js";

describe("trace file", () => {
  let dir: string;

  beforeEach(async () => {
    dir = join(await mkdtemp(join(tmpdir(), "varys-trace-")), "logs");
  });

  afterEach(async () => {
    await rm(join(dir, ".."), { recursive: true, force: true });
  });

  it("appends to one private file a day and keeps a week", async () => {
    let now = new Date(2026, 9, 22, 9, 0);
    const trace = createTraceFile({ dir, now: () => now });
    trace.write("first");
    trace.write("second");
    expect(await readFile(join(dir, "varys-2026-10-22.log"), "utf8")).toBe("first\nsecond\n");
    expect((await stat(trace.path)).mode & 0o777).toBe(0o600);

    await writeFile(join(dir, "varys-2026-10-01.log"), "old\n");
    await writeFile(join(dir, "varys-2026-10-23.log"), "");
    now = new Date(2026, 9, 29, 9, 0);
    trace.write("a week later");
    expect((await readdir(dir)).sort()).toEqual(["varys-2026-10-23.log", "varys-2026-10-29.log"]);
  });

  it("reports once when it can't write, then stops", async () => {
    const problems: string[] = [];
    // A file where the folder should be.
    await writeFile(join(dir, "..", "not-a-folder"), "a file");
    const trace = createTraceFile({
      dir: join(dir, "..", "not-a-folder", "logs"),
      onError: (problem) => problems.push(problem),
    });
    trace.write("one");
    trace.write("two");
    expect(problems).toHaveLength(1);
  });

  it("finds the last conversation", () => {
    const text = [
      "09:00  heard Hey Varys on Phone, listening…",
      "09:01  conversation ended",
      "09:05  heard Hey Varys on Phone, listening…",
      '09:06  Phone heard: "hi"',
      "",
    ].join("\n");
    expect(lastConversation(text)).toBe(
      '09:05  heard Hey Varys on Phone, listening…\n09:06  Phone heard: "hi"',
    );
    expect(lastConversation("a\nb\nc\n", 2)).toBe("b\nc");
  });
});
