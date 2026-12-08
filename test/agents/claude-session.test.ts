import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClaudeCodeAgent } from "../../src/agents/claude-code.js";
import type { AgentReply, AgentSession, SessionShow, ShownChat } from "../../src/core/providers.js";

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
    extra: {
      model?: string;
      maxTurns?: number;
      onUnprompted?: (reply: AgentReply, typed?: string) => void;
      show?: SessionShow;
    } = {},
    env: Record<string, string> = {},
    remoteControl?: boolean,
  ) {
    const agent = createClaudeCodeAgent({
      cwd: scratch,
      command: process.execPath,
      commandArgs: [fakeSession],
      env: { ...process.env, FAKE_RECORD: record, ...env },
      killGraceMs: 200,
      ...(remoteControl === undefined ? {} : { remoteControl }),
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

  it("says it can't start in a folder that is a file, instead of throwing", async () => {
    const file = join(scratch, "not-a-folder");
    await writeFile(file, "");
    const agent = createClaudeCodeAgent({ cwd: file, command: process.execPath, killGraceMs: 200 });
    session = agent.openSession?.({ runId: "run-1", tools: [{ kind: "user" }] });
    expect(await session?.send({ prompt: "hi", timeoutMs: 5000 })).toMatchObject({
      ok: false,
      error: "unavailable",
    });
    expect(session?.alive).toBe(false);
  });

  /**
   * Opens a session on a small fake `claude` written for one test: `source` runs after `send`,
   * which writes one event as a line, and `onUser`, which `source` sets to answer each message.
   */
  async function openFake(source: string, killGraceMs = 200) {
    const script = join(scratch, "fake-claude.mjs");
    await writeFile(
      script,
      `import { createInterface } from "node:readline";
const send = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
let onUser = () => {};
const answer = (spoken) =>
  send({ type: "result", subtype: "success", is_error: false, result: "", session_id: "s",
    structured_output: { ok: true, spoken } });
createInterface({ input: process.stdin })
  .on("line", (line) => {
    const message = JSON.parse(line);
    if (message.type === "control_request") {
      send({ type: "control_response",
        response: { subtype: "success", request_id: message.request_id, response: {} } });
      return;
    }
    onUser(message);
  })
  .on("close", () => process.exit(0));
${source}
`,
    );
    const agent = createClaudeCodeAgent({
      cwd: scratch,
      command: process.execPath,
      commandArgs: [script],
      killGraceMs,
    });
    session = agent.openSession?.({ runId: "run-1", tools: [{ kind: "user" }] });
    if (session === undefined) throw new Error("no session support");
    return session;
  }

  it("keeps a character whole when it is cut between two reads", async () => {
    const live = await openFake(`
onUser = () => {
  send({ type: "system", subtype: "init" });
  const line = Buffer.from(JSON.stringify({ type: "result", subtype: "success", is_error: false,
    result: "", session_id: "s", structured_output: { ok: true, spoken: "Grüße aus München" } }) + "\\n");
  // Cut inside the two bytes of the first "ü".
  const cut = line.indexOf(Buffer.from("ü")) + 1;
  process.stdout.write(line.subarray(0, cut), () =>
    setTimeout(() => process.stdout.write(line.subarray(cut)), 100));
};`);
    expect(await live.send({ prompt: "greet", timeoutMs: 5000 })).toMatchObject({
      ok: true,
      spoken: "Grüße aus München",
    });
  });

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

  it("starts a turn's time over when Claude watches the user", async () => {
    // A watch starts at 300 ms and the answer comes at 700 ms, past the 500 ms limit.
    const tool = (name: string) =>
      `send({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "${name}", input: {} }] } });`;
    const live = await openFake(`
onUser = () => {
  send({ type: "system", subtype: "init" });
  setTimeout(() => { ${tool("mcp__varys__watch")} }, 300);
  setTimeout(() => answer("You filed three invoices."), 700);
};`);
    expect(await live.send({ prompt: "watch what I do", timeoutMs: 500 })).toMatchObject({
      ok: true,
      spoken: "You filed three invoices.",
    });
    await live.close();
    // Any other tool leaves the time as it was.
    const other = await openFake(`
onUser = () => {
  send({ type: "system", subtype: "init" });
  setTimeout(() => { ${tool("mcp__varys__look")} }, 300);
  setTimeout(() => answer("Too late."), 700);
};`);
    expect(await other.send({ prompt: "look", timeoutMs: 500 })).toMatchObject({
      error: "timeout",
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

  it("says why a turn failed from what Claude wrote during it, not before", async () => {
    const failing = () =>
      openFake(`
onUser = (message) => {
  const words = message.message.content;
  send({ type: "system", subtype: "init" });
  if (words === "warn") {
    process.stderr.write("warning: rate limit almost reached\\n");
    answer("fine");
  } else if (words === "die") {
    process.stderr.write("fatal: the socket closed\\n");
    process.exit(3);
  } else if (words === "log out") {
    process.stderr.write("Not logged in. Please run /login\\n");
    process.exit(1);
  }
};`);
    const live = await failing();
    expect(await live.send({ prompt: "warn", timeoutMs: 5000 })).toMatchObject({ spoken: "fine" });
    // The next request comes a while later, as a spoken one does.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const crashed = await live.send({ prompt: "die", timeoutMs: 5000 });
    expect(crashed).toMatchObject({ ok: false, error: "crash" });
    expect(crashed.detail).toContain("the socket closed");
    expect(crashed.detail).not.toContain("rate limit");

    const again = await failing();
    expect(await again.send({ prompt: "log out", timeoutMs: 5000 })).toMatchObject({
      ok: false,
      error: "auth",
    });
  });

  it("reads a session killed mid-line with nothing on stderr as a crash", async () => {
    const live = await openFake(`
onUser = () => {
  send({ type: "system", subtype: "init" });
  // Killed while writing out work that mentions a limit and a login it never hit.
  process.stdout.write('{"type":"assistant","text":"Retry on 429: usage limit reached, not logged', () =>
    process.kill(process.pid, "SIGKILL"));
};`);
    expect(await live.send({ prompt: "go", timeoutMs: 5000 })).toMatchObject({
      ok: false,
      error: "crash",
    });
  });

  describe("when a process Claude started outlives it, holding its output", () => {
    let pidFile: string;
    beforeEach(() => {
      pidFile = join(scratch, "helper.pid");
    });
    afterEach(async () => {
      const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (pid > 0) {
        try {
          process.kill(pid);
        } catch {
          // Gone already.
        }
      }
    });

    /** Starts a helper on the fake's own output, as a command Claude runs could. "die" ends it. */
    const outlived = () =>
      openFake(`
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "inherit" });
helper.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid));
onUser = (message) => {
  send({ type: "system", subtype: "init" });
  if (message.message.content === "die") process.exit(3);
  answer("done");
};`);

    /** Resolves with what `work` gave, or "still waiting" after a while. */
    const within = <T>(work: Promise<T>) =>
      Promise.race([
        work,
        new Promise<"still waiting">((resolve) => setTimeout(() => resolve("still waiting"), 2000)),
      ]);

    it("closes the session without waiting for it", async () => {
      const live = await outlived();
      expect(await live.send({ prompt: "hi", timeoutMs: 5000 })).toMatchObject({ spoken: "done" });
      expect(await within(live.close())).toBeUndefined();
    });

    it("reports a crash mid-turn as a crash, not a timeout", async () => {
      const live = await outlived();
      expect(await within(live.send({ prompt: "die", timeoutMs: 5000 }))).toMatchObject({
        ok: false,
        error: "crash",
      });
      expect(live.alive).toBe(false);
    });
  });

  it.skipIf(process.platform === "win32")(
    "stops a turn cancelled while its image is read, without sending it",
    async () => {
      // A named pipe holds the read until the test writes to it, after the cancel.
      const frame = join(scratch, "frame.jpg");
      execFileSync("mkfifo", [frame]);
      const live = open();
      const cancel = new AbortController();
      const reply = live.send({ prompt: "hang", images: [frame], timeoutMs: 2000 }, cancel.signal);
      await new Promise((resolve) => setTimeout(resolve, 100));
      cancel.abort();
      await writeFile(frame, "jpeg-bytes");
      expect(await reply).toEqual({ ok: false, spoken: "", error: "cancelled" });
      expect(await live.send({ prompt: "still here?", timeoutMs: 5000 })).toMatchObject({
        spoken: "Turn 1: still here?",
      });
    },
  );

  describe("shown in the Claude app", () => {
    /** Opens a session asked to show, and resolves with where it shows. */
    function openShown(
      show: Omit<SessionShow, "onShown">,
      env: Record<string, string> = {},
      onUnprompted?: (reply: AgentReply, typed?: string) => void,
    ) {
      let shown: (value: ShownChat) => void = () => {};
      const where = new Promise<ShownChat>((resolve) => {
        shown = resolve;
      });
      const live = open(
        undefined,
        {
          show: { ...show, onShown: (value) => shown(value) },
          ...(onUnprompted === undefined ? {} : { onUnprompted }),
        },
        { FAKE_CONTROLS: join(scratch, "controls.jsonl"), ...env },
        true,
      );
      return { live, where };
    }

    async function controls(): Promise<Record<string, unknown>[]> {
      const text = await readFile(join(scratch, "controls.jsonl"), "utf8");
      return text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    }

    it("turns on Remote Control under the chat's name, and says where it is", async () => {
      const { live, where } = openShown({ name: "Varys, Thursday Nov 12" });
      expect(await where).toEqual({
        ok: true,
        id: "session_fake01",
        url: "https://claude.ai/code/session_fake01",
      });
      expect(await controls()).toEqual([
        { subtype: "rename_session", title: "Varys, Thursday Nov 12", source: "host" },
        {
          subtype: "remote_control",
          enabled: true,
          name: "Varys, Thursday Nov 12",
          keep_session_on_exit: true,
        },
      ]);
      // Answers still stream as before.
      const pieces: string[] = [];
      const reply = await live.send({
        prompt: "check mail",
        timeoutMs: 5000,
        onText: (text) => pieces.push(text),
      });
      expect(reply.spoken).toBe("Turn 1: check mail");
      expect(pieces.join("")).toBe("Turn 1: check mail");
      const recorded = JSON.parse(await readFile(record, "utf8")) as { args: string[] };
      expect(recorded.args).toContain("--replay-user-messages");
    });

    it("rejoins the chat an earlier process showed, or starts a new one if it is gone", async () => {
      const again = openShown({ name: "Varys, Thursday Nov 12", rejoin: "session_earlier" });
      expect(await again.where).toMatchObject({ ok: true, id: "session_earlier" });
      await again.live.close();

      const gone = openShown({ name: "Varys, Thursday Nov 12", rejoin: "gone" });
      expect(await gone.where).toMatchObject({ ok: true, id: "session_fake01" });
      const asked = (await controls()).filter((request) => request.subtype === "remote_control");
      expect(asked.map((request) => request.reattach_session_id)).toEqual([
        "session_earlier",
        "gone",
        undefined,
      ]);
    });

    it("says why the chat can't show, and works on as before", async () => {
      const { live, where } = openShown({ name: "Varys" }, { FAKE_NO_REMOTE: "1" });
      expect(await where).toEqual({
        ok: false,
        reason: "Remote Control requires a claude.ai subscription",
      });
      expect(await live.send({ prompt: "check mail", timeoutMs: 5000 })).toMatchObject({
        ok: true,
        spoken: "Turn 1: check mail",
      });
    });

    it("only names it, without Remote Control, unless that is turned on", async () => {
      let told = false;
      const live = open(
        undefined,
        { show: { name: "Varys", onShown: () => (told = true) } },
        { FAKE_CONTROLS: join(scratch, "controls.jsonl") },
      );
      expect(await live.send({ prompt: "check mail", timeoutMs: 5000 })).toMatchObject({
        ok: true,
      });
      expect(told).toBe(false);
      expect(await controls()).toEqual([
        { subtype: "rename_session", title: "Varys", source: "host" },
      ]);
      const recorded = JSON.parse(await readFile(record, "utf8")) as { args: string[] };
      expect(recorded.args).not.toContain("--replay-user-messages");
    });

    it("marks the answer to what the user typed in the app, and the next turn waits for it", async () => {
      const unprompted: { spoken: string; typed?: string }[] = [];
      const { live, where } = openShown({ name: "Varys" }, {}, (reply, typed) =>
        unprompted.push({ spoken: reply.spoken, ...(typed === undefined ? {} : { typed }) }),
      );
      await where;
      const first = await live.send({ prompt: "app types long", timeoutMs: 5000 });
      expect(first.spoken).toBe("Turn 1: app types long");
      await new Promise((resolve) => setTimeout(resolve, 100));
      // Sent while the typed turn runs: it waits for it, and the typed turn isn't stopped.
      const second = await live.send({ prompt: "and now?", timeoutMs: 5000 });
      expect(unprompted).toEqual([
        { spoken: "Typed: what is on my calendar?", typed: "what is on my calendar?" },
      ]);
      expect(second.spoken).toBe("Turn 2: and now?");
    });

    it("stops listening to a signal once the wait it gave up on is over", async () => {
      const { live, where } = openShown({ name: "Varys" });
      await where;
      await live.send({ prompt: "app types long", timeoutMs: 5000 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      // Waits for the typed turn, then runs its own.
      const turn = new AbortController();
      expect(await live.send({ prompt: "and now?", timeoutMs: 5000 }, turn.signal)).toMatchObject({
        spoken: "Turn 2: and now?",
      });
      expect(getEventListeners(turn.signal, "abort")).toEqual([]);

      const compaction = new AbortController();
      expect(await live.compact?.call(live, "Keep the diary.", compaction.signal)).toBe(true);
      expect(getEventListeners(compaction.signal, "abort")).toEqual([]);
    });

    it("marks what the user typed before Varys said anything", async () => {
      const typed: string[] = [];
      const { where } = openShown({ name: "Varys" }, { FAKE_TYPED_FIRST: "1" }, (reply, words) =>
        typed.push(`${words} -> ${reply.spoken}`),
      );
      await where;
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(typed).toEqual(["hello from my phone -> Typed: hello from my phone"]);
    });

    it("still passes on a turn Claude starts by itself as its own", async () => {
      const unprompted: { spoken: string; typed?: string }[] = [];
      const { live, where } = openShown({ name: "Varys" }, {}, (reply, typed) =>
        unprompted.push({ spoken: reply.spoken, ...(typed === undefined ? {} : { typed }) }),
      );
      await where;
      await live.send({ prompt: "start it, report later", timeoutMs: 5000 });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(unprompted).toEqual([{ spoken: "Later: the background work is done" }]);
    });
  });
});
