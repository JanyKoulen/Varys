import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { askFirstSettings } from "../../src/agents/claude-args.js";
import {
  backgroundArgs,
  backgroundedId,
  startClaudeBackground,
} from "../../src/agents/claude-background.js";
import { createClaudeCodeAgent } from "../../src/agents/claude-code.js";
import { createRunQueue } from "../../src/agents/run-queue.js";

const fake = fileURLToPath(new URL("./fixtures/fake-claude-background.mjs", import.meta.url));
const user = [{ kind: "user" as const }];

describe("backgroundArgs", () => {
  it("starts a named background session with the user's own settings, the prompt last", () => {
    const built = backgroundArgs(
      { prompt: "-count the commits", name: "count  the\ncommits", tools: user },
      {
        model: "opus",
        remoteControl: true,
        hooks: { approve: { command: "varys approve" }, allowed: { command: "varys allowed" } },
      },
    );
    expect(built).toEqual({
      ok: true,
      args: [
        "--bg",
        "--name",
        "count the commits",
        "--remote-control",
        "count the commits",
        "--permission-mode",
        "auto",
        "--settings",
        askFirstSettings({
          approve: { command: "varys approve" },
          allowed: { command: "varys allowed" },
        }),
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
      { remoteControl: true },
    );
    if (!built.ok) throw new Error(built.reason);
    expect(built.args.slice(0, 4)).toEqual(["--bg", "--resume", "abc-123", "--remote-control"]);
    expect(built.args).not.toContain("--name");
  });

  it("leaves Remote Control off unless it is turned on", () => {
    for (const remoteControl of [undefined, false]) {
      const built = backgroundArgs(
        { prompt: "x", name: "x", tools: user },
        remoteControl === undefined ? {} : { remoteControl },
      );
      if (!built.ok) throw new Error(built.reason);
      expect(built.args).not.toContain("--remote-control");
    }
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
    // Carrying on a session that is still running starts a copy, under an id of its own.
    expect(
      backgroundedId(
        "note: session b6a5176a is already running in the background, so this started a copy as c85bb60d.\nbackgrounded · c85bb60d\n",
      ),
    ).toBe("c85bb60d");
    expect(backgroundedId("Workspace not trusted.")).toBeUndefined();
  });
});

describe("startClaudeBackground", () => {
  let dir: string;
  let record: string;
  beforeEach(async () => {
    // Its real path: on a Mac the temporary folder is under /var, a link to /private/var, and
    // the started process reports where it really runs.
    dir = await realpath(await mkdtemp(join(tmpdir(), "varys-bg-")));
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
    expect(started).toEqual({ ok: true, id: "7c5dcf5d", open: "claude attach 7c5dcf5d" });
    // One command: the short id it prints is all Varys needs, so the user hears back at once.
    const [start, ...more] = await calls();
    expect(more).toEqual([]);
    expect(start?.args).toContain("--bg");
    expect(start?.args.at(-1)).toBe("how many commits?");
    expect(start?.run).toBeNull();
    expect(start?.cwd).toBe(dir);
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

  it("starts it without the Claude app listing when Claude Code refuses Remote Control", async () => {
    const started = await startClaudeBackground(
      { prompt: "x", name: "x", tools: user },
      {
        cwd: dir,
        command: process.execPath,
        commandArgs: [fake],
        env: { ...process.env, FAKE_RECORD: record, FAKE_NO_REMOTE: "1" },
        remoteControl: true,
      },
    );
    expect(started).toEqual({ ok: true, id: "7c5dcf5d", open: "claude attach 7c5dcf5d" });
    const [first, second, ...more] = await calls();
    expect(first?.args).toContain("--remote-control");
    expect(second?.args).not.toContain("--remote-control");
    expect(more).toEqual([]);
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
        approveCommand: { command: "varys approve" },
        allowedCommand: { command: "varys allowed" },
      }),
      { maxUnaskedRunsPerHour: 1 },
    );
    const started = await agent.startVisible?.({ prompt: "hi", name: "say hi", tools: user });
    expect(started?.ok).toBe(true);
    const [start] = await calls();
    expect(start?.args).toContain(
      askFirstSettings({
        approve: { command: "varys approve" },
        allowed: { command: "varys allowed" },
      }),
    );
  });

  it("leaves the permission hooks to the Varys plugin when the user has it on", async () => {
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
        approveCommand: { command: "varys approve" },
        allowedCommand: { command: "varys allowed" },
      },
    );
    expect(started.ok).toBe(true);
    const [start] = await calls();
    expect(start?.args).toContain(askFirstSettings(undefined));
  });
});
