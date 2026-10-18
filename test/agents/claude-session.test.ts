import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClaudeCodeAgent } from "../../src/agents/claude-code.js";
import type { AgentSession } from "../../src/core/providers.js";

const fakeSession = fileURLToPath(new URL("./fixtures/fake-claude-session.mjs", import.meta.url));

describe("Claude Code session", () => {
  let scratch: string;
  let record: string;
  let session: AgentSession | undefined;

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "varys-claude-session-"));
    record = join(scratch, "record.json");
  });

  afterEach(async () => {
    await session?.close();
    await rm(scratch, { recursive: true, force: true });
  });

  function open(resumeSessionId?: string) {
    const agent = createClaudeCodeAgent({
      cwd: scratch,
      command: process.execPath,
      commandArgs: [fakeSession],
      env: { ...process.env, FAKE_RECORD: record },
      killGraceMs: 200,
    });
    session = agent.openSession?.({
      runId: "run-1",
      tools: [{ kind: "user" }],
      ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
    });
    if (session === undefined) throw new Error("no session support");
    return session;
  }

  it("answers several turns from one process", async () => {
    const live = open("earlier");
    const events: string[] = [];
    const first = await live.send({
      prompt: "check mail",
      timeoutMs: 5000,
      onProgress: (event) => events.push(event.type === "started" ? "started" : event.name),
    });
    expect(first).toMatchObject({ ok: true, spoken: "Turn 1: check mail", sessionId: "session-1" });
    expect(events).toEqual(["started", "Read"]);
    expect(await live.send({ prompt: "and tomorrow?", timeoutMs: 5000 })).toMatchObject({
      spoken: "Turn 2: and tomorrow?",
    });
    const recorded = JSON.parse(await readFile(record, "utf8")) as { args: string[]; run: string };
    expect(recorded.run).toBe("run-1");
    expect(recorded.args).toEqual(
      expect.arrayContaining(["--input-format", "stream-json", "--resume", "earlier"]),
    );
    expect(recorded.args.slice(recorded.args.indexOf("--output-format"))[1]).toBe("stream-json");
  });

  it("runs turns one at a time", async () => {
    const live = open();
    const [a, b] = await Promise.all([
      live.send({ prompt: "one", timeoutMs: 5000 }),
      live.send({ prompt: "two", timeoutMs: 5000 }),
    ]);
    expect([a.spoken, b.spoken]).toEqual(["Turn 1: one", "Turn 2: two"]);
  });

  it("ends the process on a timeout and reports a crash as such", async () => {
    const live = open();
    expect(await live.send({ prompt: "hang", timeoutMs: 100 })).toMatchObject({ error: "timeout" });
    expect(live.alive).toBe(false);
    expect(await live.send({ prompt: "again", timeoutMs: 1000 })).toMatchObject({ error: "crash" });

    const dying = open();
    expect(await dying.send({ prompt: "die", timeoutMs: 5000 })).toMatchObject({ ok: false });
    expect(dying.alive).toBe(false);
  });

  it("stops a turn when it is cancelled", async () => {
    const live = open();
    const cancel = new AbortController();
    const reply = live.send({ prompt: "hang", timeoutMs: 5000 }, cancel.signal);
    setTimeout(() => cancel.abort(), 50);
    expect(await reply).toMatchObject({ error: "cancelled" });
  });
});
