import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClaudeCodeAgent } from "../../src/agents/claude-code.js";
import type { AgentReply, AgentSession } from "../../src/core/providers.js";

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

  function open(
    resumeSessionId?: string,
    extra: { model?: string; maxTurns?: number; onUnprompted?: (reply: AgentReply) => void } = {},
  ) {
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
      ...extra,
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

  it("gives the answer piece by piece while it is written", async () => {
    const live = open();
    const pieces: string[] = [];
    const events: string[] = [];
    const reply = await live.send({
      prompt: 'say "hi" ⇒ there',
      timeoutMs: 5000,
      onText: (text) => pieces.push(text),
      onProgress: (event) => events.push(event.type === "started" ? "started" : event.name),
    });
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.join("")).toBe('Turn 1: say "hi" ⇒ there');
    expect(reply.spoken).toBe('Turn 1: say "hi" ⇒ there');
    // A partial message doesn't count a tool call twice.
    expect(events).toEqual(["started", "Read"]);
    const recorded = JSON.parse(await readFile(record, "utf8")) as { args: string[] };
    expect(recorded.args).toContain("--include-partial-messages");
  });

  it("runs turns one at a time", async () => {
    const live = open();
    const [a, b] = await Promise.all([
      live.send({ prompt: "one", timeoutMs: 5000 }),
      live.send({ prompt: "two", timeoutMs: 5000 }),
    ]);
    expect([a.spoken, b.spoken]).toEqual(["Turn 1: one", "Turn 2: two"]);
  });

  it("stops a timed-out turn with an interrupt and keeps the process", async () => {
    const live = open();
    expect(await live.send({ prompt: "hang", timeoutMs: 100 })).toMatchObject({ error: "timeout" });
    expect(live.alive).toBe(true);
    expect(await live.send({ prompt: "again", timeoutMs: 5000 })).toMatchObject({
      ok: true,
      spoken: "Turn 1: again",
    });
  });

  it("ends the process when Claude doesn't confirm the interrupt, and reports a crash", async () => {
    const live = open();
    expect(await live.send({ prompt: "hang deaf", timeoutMs: 100 })).toMatchObject({
      error: "timeout",
    });
    expect(await live.send({ prompt: "again", timeoutMs: 1000 })).toMatchObject({ error: "crash" });
    expect(live.alive).toBe(false);

    const dying = open();
    expect(await dying.send({ prompt: "die", timeoutMs: 5000 })).toMatchObject({ ok: false });
    expect(dying.alive).toBe(false);
  });

  it("adds words to the running turn", async () => {
    const live = open();
    expect(live.steer?.("too early")).toBe(false);
    const reply = live.send({ prompt: "slow search", timeoutMs: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(live.steer?.("scroll a bit more")).toBe(true);
    expect(await reply).toMatchObject({ spoken: "Turn 1: slow search + scroll a bit more" });
    expect(await live.send({ prompt: "next", timeoutMs: 5000 })).toMatchObject({
      spoken: "Turn 2: next",
    });
  });

  it("passes on a turn Claude starts by itself, and the next turn waits for it", async () => {
    const unprompted: AgentReply[] = [];
    const live = open(undefined, { onUnprompted: (reply) => unprompted.push(reply) });
    const first = await live.send({ prompt: "start it, report later", timeoutMs: 5000 });
    // Sent while Claude's own turn runs: it waits for that turn's reply.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = await live.send({ prompt: "and now?", timeoutMs: 5000 });
    expect(first.spoken).toBe("Turn 1: start it, report later");
    expect(unprompted.map((reply) => reply.spoken)).toEqual(["Later: the background work is done"]);
    expect(second.spoken).toBe("Turn 2: and now?");
  });

  it("sends a turn's images inline and passes the model and turn limit", async () => {
    const frame = join(scratch, "frame.jpg");
    await writeFile(frame, "jpeg-bytes");
    const live = open(undefined, { model: "haiku", maxTurns: 8 });
    expect(
      await live.send({ prompt: "who is it?", images: [frame], timeoutMs: 5000 }),
    ).toMatchObject({
      ok: true,
      spoken: "Turn 1: [image/jpeg 10 bytes] who is it?",
    });
    const recorded = JSON.parse(await readFile(record, "utf8")) as { args: string[] };
    expect(recorded.args).toEqual(expect.arrayContaining(["--model", "haiku", "--max-turns", "8"]));

    // An image that can't be read fails the turn without breaking the session.
    expect(
      await live.send({ prompt: "again", images: [join(scratch, "gone.jpg")], timeoutMs: 5000 }),
    ).toMatchObject({ ok: false, error: "crash" });
    expect(await live.send({ prompt: "still here?", timeoutMs: 5000 })).toMatchObject({
      spoken: "Turn 2: still here?",
    });
  });

  it("says how much the session holds after each turn, not counting a helper's steps", async () => {
    const live = open();
    expect((await live.send({ prompt: "check mail", timeoutMs: 5000 })).contextTokens).toBe(21_000);
    expect((await live.send({ prompt: "and tomorrow?", timeoutMs: 5000 })).contextTokens).toBe(
      22_000,
    );
  });

  it("shortens the session in place with Claude Code's /compact, and carries on", async () => {
    const live = open();
    await live.send({ prompt: "check mail", timeoutMs: 5000 });
    const compact = live.compact;
    if (compact === undefined) throw new Error("no compact");
    expect(await compact.call(live, "Keep  the\n diary.")).toBe(true);
    // The next turn starts from the summary, in the same process.
    expect(await live.send({ prompt: "what did I ask?", timeoutMs: 5000 })).toMatchObject({
      spoken: "Turn 2: what did I ask?",
      contextTokens: 4000,
    });
    expect(live.alive).toBe(true);
  });

  it("says it didn't shorten the session when stopped first", async () => {
    const live = open();
    const busy = live.send({ prompt: "hang", timeoutMs: 5000 });
    const stop = new AbortController();
    const compacting = live.compact?.call(live, "Keep the diary.", stop.signal);
    stop.abort();
    expect(await compacting).toBe(false);
    await live.close();
    expect((await busy).ok).toBe(false);
  });

  it("stops a turn when it is cancelled", async () => {
    const live = open();
    const cancel = new AbortController();
    const reply = live.send({ prompt: "hang", timeoutMs: 5000 }, cancel.signal);
    setTimeout(() => cancel.abort(), 50);
    expect(await reply).toMatchObject({ error: "cancelled" });
    // The interrupt keeps the process: the next turn needs no new start.
    expect(live.alive).toBe(true);
    expect(await live.send({ prompt: "still here?", timeoutMs: 5000 })).toMatchObject({
      spoken: "Turn 1: still here?",
    });
  });
});
