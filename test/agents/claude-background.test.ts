import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  backgroundArgs,
  backgroundedId,
  listedSessionId,
  startClaudeBackground,
} from "../../src/agents/claude-background.js";
import { askFirstSettings, createClaudeCodeAgent } from "../../src/agents/claude-code.js";
import { createRunQueue } from "../../src/agents/run-queue.js";

const fake = fileURLToPath(new URL("./fixtures/fake-claude-background.mjs", import.meta.url));
const user = [{ kind: "user" as const }];

describe("backgroundArgs", () => {
  it("starts a named background session with the user's own settings, the prompt last", () => {
    const built = backgroundArgs(
      { prompt: "-count the commits", name: "count  the\ncommits", tools: user },
      { model: "opus", approveCommand: "varys approve" },
    );
    expect(built).toEqual({
      ok: true,
      args: [
        "--bg",
        "--name",
        "count the commits",
        "--permission-mode",
        "auto",
        "--settings",
        askFirstSettings("varys approve"),
        "--chrome",
        "--model",
        "opus",
        "--",
        "-count the commits",
      ],
    });
  });

  it("carries on an earlier chat under its own name", () => {
    const built = backgroundArgs(
      { prompt: "and the tests?", name: "x", tools: user, resume: "abc-123" },
      {},
    );
    if (!built.ok) throw new Error(built.reason);
    expect(built.args.slice(0, 3)).toEqual(["--bg", "--resume", "abc-123"]);
    expect(built.args).not.toContain("--name");
  });

  it("refuses narrower tools, which a session the user drives can't keep to", () => {
    expect(backgroundArgs({ prompt: "x", name: "x", tools: [{ kind: "read" }] }, {}).ok).toBe(
      false,
    );
  });
});

describe("what Claude Code prints", () => {
  it("finds the short id of the session it backgrounded", () => {
    expect(backgroundedId("Starting background service…\nbackgrounded · 7c5dcf5d · fix it\n")).toBe(
      "7c5dcf5d",
    );
    expect(backgroundedId("backgrounded · 104e1168\n")).toBe("104e1168");
    expect(backgroundedId("Workspace not trusted.")).toBeUndefined();
  });

  it("finds a session's full id in the list of background sessions", () => {
    const json = JSON.stringify([
      { id: "aaaa1111", sessionId: "aaaa1111-0000" },
      { id: "7c5dcf5d", sessionId: "7c5dcf5d-1234" },
    ]);
    expect(listedSessionId(json, "7c5dcf5d")).toBe("7c5dcf5d-1234");
    expect(listedSessionId(json, "ffffffff")).toBeUndefined();
    expect(listedSessionId("not json", "7c5dcf5d")).toBeUndefined();
  });
});

describe("startClaudeBackground", () => {
  let dir: string;
  let record: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-bg-"));
    record = join(dir, "calls.jsonl");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const calls = async () =>
    (await readFile(record, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[]; run: string | null; cwd: string });

  it("starts it in the folder, unmarked, so its hooks report it like the user's own", async () => {
    const started = await startClaudeBackground(
      { prompt: "how many commits?", name: "count the commits", tools: user },
      {
        cwd: dir,
        command: process.execPath,
        commandArgs: [fake],
        env: { ...process.env, FAKE_RECORD: record, VARYS_RUN: "outer-run" },
      },
    );
    expect(started).toEqual({
      ok: true,
      id: "7c5dcf5d",
      sessionId: "7c5dcf5d-aaaa-bbbb-cccc-dddddddddddd",
      open: "claude attach 7c5dcf5d",
    });
    const [start, list] = await calls();
    expect(start?.args).toContain("--bg");
    expect(start?.args.at(-1)).toBe("how many commits?");
    expect(start?.run).toBeNull();
    expect(start?.cwd).toBe(dir);
    expect(list?.args).toEqual(["agents", "--json", "--all", "--cwd", dir]);
  });

  it("fails with Claude Code's reason, e.g. a folder it doesn't trust yet", async () => {
    const started = await startClaudeBackground(
      { prompt: "x", name: "x", tools: user },
      {
        cwd: dir,
        command: process.execPath,
        commandArgs: [fake],
        env: { ...process.env, FAKE_UNTRUSTED: "1" },
      },
    );
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.reason).toContain("Workspace not trusted");
  });

  it("fails when claude isn't installed", async () => {
    const started = await startClaudeBackground(
      { prompt: "x", name: "x", tools: user },
      { cwd: dir, command: join(dir, "no-such-claude") },
    );
    expect(started).toEqual({ ok: false, reason: "claude was not found on PATH" });
  });

  it("is what Claude Code's agent offers, through the run queue too", async () => {
    const agent = createRunQueue(
      createClaudeCodeAgent({
        cwd: dir,
        command: process.execPath,
        commandArgs: [fake],
        // No Claude Code settings there, so no Varys plugin.
        env: { ...process.env, FAKE_RECORD: record, CLAUDE_CONFIG_DIR: dir },
        approveCommand: "varys approve",
      }),
      { maxRunsPerDay: 1 },
    );
    const started = await agent.startVisible?.({ prompt: "hi", name: "say hi", tools: user });
    expect(started?.ok).toBe(true);
    const [start] = await calls();
    expect(start?.args).toContain(askFirstSettings("varys approve"));
  });

  it("leaves the permission hook to the Varys plugin when the user has it on", async () => {
    await writeFile(
      join(dir, "settings.json"),
      JSON.stringify({ enabledPlugins: { "varys@varys": true } }),
    );
    const started = await startClaudeBackground(
      { prompt: "hi", name: "say hi", tools: user },
      {
        cwd: dir,
        command: process.execPath,
        commandArgs: [fake],
        env: { ...process.env, FAKE_RECORD: record, CLAUDE_CONFIG_DIR: dir },
        approveCommand: "varys approve",
      },
    );
    expect(started.ok).toBe(true);
    const [start] = await calls();
    expect(start?.args).toContain(askFirstSettings(undefined));
    expect(start?.args).not.toContain(askFirstSettings("varys approve"));
  });
});
