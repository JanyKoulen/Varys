import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  codexInbox,
  codexQueueArgs,
  codexQueueResult,
  sendToCodex,
} from "../../src/agents/codex-inbox.js";
import type { CommandResult } from "../../src/agents/process.js";

const thread = "019a4f2e-7c1b-7d3e-9a10-2b3c4d5e6f70";

function ended(exitCode: number, stderr = "", extra: Partial<CommandResult> = {}): CommandResult {
  return { exitCode, signal: null, stdout: "", stderr, timedOut: false, aborted: false, ...extra };
}

describe("codex inbox", () => {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-codex-inbox-"));
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("takes only a thread id as a session's inbox", () => {
    expect(codexInbox(thread)).toBe(thread);
    expect(codexInbox(thread.toUpperCase())).toBe(thread.toUpperCase());
    expect(codexInbox("--remote=evil")).toBeUndefined();
    expect(codexInbox("s1")).toBeUndefined();
    expect(codexInbox(undefined)).toBeUndefined();
  });

  it("keeps words that start with a dash as the message", () => {
    expect(codexQueueArgs(thread, "--help me")).toEqual([
      "queue",
      `--thread=${thread}`,
      "--message=--help me",
    ]);
  });

  it("says what went wrong, and never takes a failure for a closed session", () => {
    expect(codexQueueResult(ended(0))).toEqual({ sent: true });
    expect(codexQueueResult(ended(2, "error: unrecognized subcommand 'queue'\n"))).toEqual({
      sent: false,
      reason: "failed",
      error: "it needs Codex 0.149 or later",
    });
    expect(codexQueueResult(ended(1, "\nError: thread not found\n"))).toEqual({
      sent: false,
      reason: "failed",
      error: "Error: thread not found",
    });
    expect(codexQueueResult(ended(1, "", { timedOut: true }))).toMatchObject({
      error: "Codex didn't take it in time",
    });
    const missing = Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });
    expect(codexQueueResult(ended(-1, "", { spawnError: missing }))).toMatchObject({
      error: "Codex isn't installed here",
    });
  });

  it.skipIf(process.platform === "win32")("queues the words with codex queue", async () => {
    const seen = join(folder, "args.txt");
    const codex = join(folder, "codex");
    await writeFile(
      codex,
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${seen}'\necho "Queued message q1 for thread $2."\n`,
    );
    await chmod(codex, 0o755);
    expect(await sendToCodex(thread, "ship it", { command: codex })).toEqual({ sent: true });
    expect((await readFile(seen, "utf8")).trim().split("\n")).toEqual([
      "queue",
      `--thread=${thread}`,
      "--message=ship it",
    ]);
  });

  it("refuses anything but a thread id without starting Codex", async () => {
    expect(await sendToCodex("s1", "hi", { command: join(folder, "none") })).toEqual({
      sent: false,
      reason: "failed",
      error: "that isn't a Codex session",
    });
  });
});
