import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCodexAgent } from "../../src/agents/codex.js";
import { codexAskYourselfNote } from "../../src/agents/codex-args.js";
import { codexItemTool, codexTurnReply } from "../../src/agents/codex-session.js";
import type { AgentSession, ToolGrant } from "../../src/core/providers.js";
import { turnPastItsLimit } from "./turn-clock.js";

const fakeServer = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));

interface Recorded {
  args: string[];
  run: string;
  requests: Array<{ method: string; params: Record<string, unknown> }>;
}

describe("Codex session", () => {
  let scratch: string;
  let record: string;
  let session: AgentSession | undefined;

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "varys-codex-session-"));
    record = join(scratch, "record.json");
  });

  afterEach(async () => {
    await session?.close();
    await rm(scratch, { recursive: true, force: true });
  });

  function open(resumeSessionId?: string, tools: ToolGrant[] = [{ kind: "read" }]) {
    const agent = createCodexAgent({
      cwd: scratch,
      command: process.execPath,
      commandArgs: [fakeServer],
      env: { ...process.env, FAKE_RECORD: record, CODEX_HOME: scratch },
      killGraceMs: 200,
      varysMcp: [process.execPath, "varys.js", "mcp"],
    });
    session = agent.openSession?.({
      runId: "run-1",
      tools,
      ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
    });
    if (session === undefined) throw new Error("no session support");
    return session;
  }

  const recorded = async () => JSON.parse(await readFile(record, "utf8")) as Recorded;

  /**
   * Opens a session and runs one turn on it, so the app-server is up: a turn's time limit
   * counts from when it is sent, and a busy machine can take most of a short one to start node.
   */
  async function openWarm() {
    const live = open();
    expect(await live.send({ prompt: "warm up", timeoutMs: 5000 })).toMatchObject({ ok: true });
    return live;
  }

  /** Opens a session on an app-server written for one test, as a node script. */
  async function openScript(source: string) {
    const script = join(scratch, "app-server.mjs");
    await writeFile(script, source);
    const agent = createCodexAgent({
      cwd: scratch,
      command: process.execPath,
      commandArgs: [script],
      killGraceMs: 200,
    });
    session = agent.openSession?.({ runId: "run-1", tools: [{ kind: "read" }] });
    if (session === undefined) throw new Error("no session support");
    return session;
  }

  /** An app-server that reads every request and answers none. */
  const silentServer = "process.stdin.resume();\n";

  it("answers several turns in one thread, streaming the spoken words", async () => {
    const live = open();
    const streamed: string[] = [];
    const first = await live.send({
      prompt: "check mail",
      timeoutMs: 5000,
      onText: (text) => streamed.push(text),
    });
    expect(first).toMatchObject({ ok: true, spoken: "Turn 1: check mail", sessionId: "thread-1" });
    expect(first.usage).toEqual({ inputTokens: 40, cachedTokens: 60, outputTokens: 10 });
    expect(streamed.join("")).toBe("Turn 1: check mail");
    const second = await live.send({ prompt: "and tomorrow?", timeoutMs: 5000 });
    expect(second).toMatchObject({ spoken: "Turn 2: and tomorrow?" });
    // Each turn counts only its own tokens.
    expect(second.usage).toEqual({ inputTokens: 40, cachedTokens: 60, outputTokens: 10 });

    const log = await recorded();
    expect(log.args).toEqual(["app-server"]);
    expect(log.run).toBe("run-1");
    const start = log.requests.find((each) => each.method === "thread/start");
    expect(start?.params).toMatchObject({
      cwd: scratch,
      approvalPolicy: "never",
      sandbox: "read-only",
      config: {
        web_search: "disabled",
        "mcp_servers.varys.default_tools_approval_mode": "approve",
      },
    });
    expect(start?.params).not.toHaveProperty("approvalsReviewer");
    expect(String(start?.params.developerInstructions)).toMatch(/structured reply/);
    const turn = log.requests.find((each) => each.method === "turn/start");
    expect(turn?.params.outputSchema).toMatchObject({ required: ["ok", "spoken"] });
  });

  it("lets a granted server's tools run without asking, when the user's Codex has it", async () => {
    await writeFile(join(scratch, "config.toml"), '[mcp_servers.calendar]\ncommand = "cal"\n');
    const tools: ToolGrant[] = [
      { kind: "mcp", server: "calendar" },
      { kind: "mcp", server: "unknown" },
    ];
    expect(await open(undefined, tools).send({ prompt: "hi", timeoutMs: 5000 })).toMatchObject({
      ok: true,
    });
    const start = (await recorded()).requests.find((each) => each.method === "thread/start");
    const config = start?.params.config as Record<string, unknown>;
    expect(config["mcp_servers.calendar.default_tools_approval_mode"]).toBe("approve");
    expect(Object.keys(config).some((key) => key.includes("unknown"))).toBe(false);
  });

  it("runs a session with the user's tools outside the sandbox, as Claude Code runs", async () => {
    const own = open(undefined, [{ kind: "user" }]);
    expect(await own.send({ prompt: "hi", timeoutMs: 5000 })).toMatchObject({ ok: true });
    const start = (await recorded()).requests.find((each) => each.method === "thread/start");
    expect(start?.params).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandbox: "danger-full-access",
    });
    expect(String(start?.params.developerInstructions)).not.toMatch(/sandbox/);
  });

  it("asks out loud before ask-first steps with the user's tools, trusted as Codex says", async () => {
    const approve = "varys approve --source codex";
    const agent = createCodexAgent({
      cwd: scratch,
      command: process.execPath,
      commandArgs: [fakeServer],
      env: { ...process.env, FAKE_RECORD: record, CODEX_HOME: scratch },
      killGraceMs: 200,
      approveCommand: approve,
    });
    session = agent.openSession?.({ runId: "run-1", tools: [{ kind: "user" }] });
    expect(await session?.send({ prompt: "hi", timeoutMs: 5000 })).toMatchObject({ ok: true });
    const log = await recorded();
    expect(log.args.at(-1)).toBe("app-server");
    expect(log.args.find((arg) => arg.startsWith("hooks.PreToolUse="))).toContain(approve);
    const start = log.requests.find((request) => request.method === "thread/start");
    expect(start?.params.config).toMatchObject({
      "hooks.state": {
        "/<session-flags>/config.toml:preToolUse:0:0": { trusted_hash: `sha256:${approve}` },
      },
    });
    expect(String(start?.params.developerInstructions)).not.toContain(codexAskYourselfNote);
  });

  it("gives no hooks to a session without the user's tools", async () => {
    const agent = createCodexAgent({
      cwd: scratch,
      command: process.execPath,
      commandArgs: [fakeServer],
      env: { ...process.env, FAKE_RECORD: record, CODEX_HOME: scratch },
      killGraceMs: 200,
      approveCommand: "varys approve --source codex",
    });
    session = agent.openSession?.({ runId: "run-1", tools: [{ kind: "read" }] });
    expect(await session?.send({ prompt: "hi", timeoutMs: 5000 })).toMatchObject({ ok: true });
    const log = await recorded();
    expect(log.args).toEqual(["app-server"]);
    expect(log.requests.map((request) => request.method)).not.toContain("hooks/list");
  });

  it("resumes the earlier thread, or starts anew when it is gone", async () => {
    expect(await open("earlier").send({ prompt: "hi", timeoutMs: 5000 })).toMatchObject({
      sessionId: "earlier",
    });
    await session?.close();
    expect(await open("gone").send({ prompt: "hi", timeoutMs: 5000 })).toMatchObject({
      ok: true,
      sessionId: "thread-1",
    });
  });

  it("reports tools in Varys's names", async () => {
    const live = open();
    const tools: string[] = [];
    await live.send({
      prompt: "tool time",
      timeoutMs: 5000,
      onProgress: (event) => {
        if (event.type === "tool") tools.push(event.name);
      },
    });
    expect(tools).toEqual(["shell", "mcp__calendar__list_events"]);
  });

  it("adds words to the running turn", async () => {
    const live = open();
    const reply = live.send({ prompt: "slow one", timeoutMs: 5000 });
    expect(live.steer?.("also tomorrow")).toBe(false); // Codex hasn't started the turn yet.
    // A refused steer changes nothing, so asking until Codex has started the turn is safe,
    // however long the fake app-server takes to start on a busy machine.
    await vi.waitFor(() => expect(live.steer?.("also tomorrow")).toBe(true));
    expect((await reply).spoken).toBe("Turn 1: slow one + also tomorrow");
    expect(live.steer?.("too late")).toBe(false);
  });

  it("stops a turn on timeout and keeps the process for the next", async () => {
    const live = await openWarm();
    expect(await live.send({ prompt: "hang", timeoutMs: 150 })).toMatchObject({
      error: "timeout",
    });
    expect(live.alive).toBe(true);
    expect(await live.send({ prompt: "next", timeoutMs: 5000 })).toMatchObject({
      spoken: "Turn 3: next",
    });
    expect((await recorded()).requests.map((each) => each.method)).toContain("turn/interrupt");
  });

  it("starts a turn's time over when Codex watches the user, and only then", async () => {
    const live = await openWarm();
    expect(await turnPastItsLimit(live, "watching")).toMatchObject({
      ok: true,
      spoken: "Turn 2: watching + I'm done.",
    });
    expect(await turnPastItsLimit(live, "looking")).toMatchObject({ error: "timeout" });
  });

  it("cancels through the signal", async () => {
    const live = await openWarm();
    const controller = new AbortController();
    const reply = live.send({ prompt: "hang", timeoutMs: 5000 }, controller.signal);
    setTimeout(() => controller.abort(), 100);
    expect(await reply).toMatchObject({ error: "cancelled" });
    expect(live.alive).toBe(true);
  });

  it("ends the process when Codex ignores the interrupt", async () => {
    const live = await openWarm();
    expect(await live.send({ prompt: "hang deaf", timeoutMs: 100 })).toMatchObject({
      error: "timeout",
    });
    expect(await live.send({ prompt: "next", timeoutMs: 5000 })).toMatchObject({
      error: "crash",
    });
    expect(live.alive).toBe(false);
  });

  it("gives up on a turn when Codex never gets ready, and on the session too", async () => {
    const live = await openScript(silentServer);
    expect(await live.send({ prompt: "hi", timeoutMs: 150 })).toMatchObject({ error: "timeout" });
    expect(live.alive).toBe(false);
    // The turn after it isn't held up behind the first.
    expect(await live.send({ prompt: "again", timeoutMs: 5000 })).toMatchObject({ ok: false });
  });

  it("cancels a turn while Codex is still getting ready", async () => {
    const live = await openScript(silentServer);
    const controller = new AbortController();
    const reply = live.send({ prompt: "hi", timeoutMs: 60_000 }, controller.signal);
    setTimeout(() => controller.abort(), 50);
    expect(await reply).toMatchObject({ error: "cancelled" });
  });

  it("ends the process when Codex never starts the turn it stopped", async () => {
    // Answers the first turn, then never answers `turn/start` again.
    const live = await openScript(`
      import { createInterface } from "node:readline";
      const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
      let turns = 0;
      createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        if (method === "initialize") send({ id, result: {} });
        if (method === "thread/start") send({ id, result: { thread: { id: "thread-1" } } });
        if (method !== "turn/start" || ++turns > 1) return;
        send({ id, result: { turn: { id: "turn-1" } } });
        const text = JSON.stringify({ ok: true, spoken: "Ready." });
        const item = { type: "agentMessage", id: "m", text };
        send({ method: "item/completed", params: { turnId: "turn-1", item } });
        send({ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
      });
    `);
    expect(await live.send({ prompt: "hi", timeoutMs: 5000 })).toMatchObject({ ok: true });
    expect(await live.send({ prompt: "hang", timeoutMs: 100 })).toMatchObject({
      error: "timeout",
    });
    expect(await live.send({ prompt: "next", timeoutMs: 2000 })).toMatchObject({
      error: "crash",
    });
    expect(live.alive).toBe(false);
  });

  it("keeps a character of the answer whole when it is cut between two reads", async () => {
    const spoken = "Grüße aus München";
    const live = await openScript(`
      import { createInterface } from "node:readline";
      const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        if (method === "initialize") send({ id, result: {} });
        if (method === "thread/start") send({ id, result: { thread: { id: "thread-1" } } });
        if (method !== "turn/start") return;
        send({ id, result: { turn: { id: "turn-1" } } });
        const text = JSON.stringify({ ok: true, spoken: ${JSON.stringify(spoken)} });
        const item = { type: "agentMessage", id: "m", text };
        const output = Buffer.from(
          JSON.stringify({ method: "item/completed", params: { turnId: "turn-1", item } }) + "\\n" +
          JSON.stringify({ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } }) + "\\n",
        );
        // Cut inside the two bytes of the first "ü".
        const cut = output.indexOf(Buffer.from("ü")) + 1;
        process.stdout.write(output.subarray(0, cut), () =>
          setTimeout(() => process.stdout.write(output.subarray(cut)), 100));
      });
    `);
    expect(await live.send({ prompt: "hi", timeoutMs: 5000 })).toMatchObject({ ok: true, spoken });
  });

  it("says why a turn failed", async () => {
    const reply = await open().send({ prompt: "fail", timeoutMs: 5000 });
    expect(reply).toMatchObject({ ok: false, error: "rate_limit" });
  });

  it("says which model the service turned down, as Codex reports it", async () => {
    const reply = await open().send({ prompt: "unknown model", timeoutMs: 5000 });
    // The model Codex says the thread runs, from its own settings when Varys sets none.
    expect(reply).toMatchObject({ ok: false, error: "model", model: "gpt-5.5" });
  });

  it("reports a crash mid-turn at once when a process Codex started holds its output", async () => {
    const pidFile = join(scratch, "helper.pid");
    const live = await openScript(`
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        if (method === "initialize") send({ id, result: {} });
        if (method === "thread/start") send({ id, result: { thread: { id: "thread-1" } } });
        if (method !== "turn/start") return;
        const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "inherit" });
        writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid));
        process.exit(3);
      });
    `);
    try {
      const started = Date.now();
      expect(await live.send({ prompt: "hi", timeoutMs: 5000 })).toMatchObject({ error: "crash" });
      expect(Date.now() - started).toBeLessThan(2500);
      expect(live.alive).toBe(false);
    } finally {
      const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (pid > 0) {
        try {
          process.kill(pid);
        } catch {
          // Gone already.
        }
      }
    }
  });

  it("refuses grants Codex can't hold to", async () => {
    const reply = await open(undefined, [{ kind: "browser" }]).send({
      prompt: "hi",
      timeoutMs: 5000,
    });
    expect(reply).toMatchObject({ ok: false, error: "denied" });
  });

  it("is unavailable when codex isn't installed", async () => {
    const agent = createCodexAgent({ cwd: scratch, command: "varys-no-such-codex" });
    session = agent.openSession?.({ runId: "r", tools: [{ kind: "read" }] });
    const unavailable = {
      ok: false,
      error: "unavailable",
      detail: "codex was not found on PATH",
    };
    expect(await session?.send({ prompt: "hi", timeoutMs: 5000 })).toMatchObject(unavailable);
    expect(session?.alive).toBe(false);
    // Every later turn says so too, as a one-off run does.
    expect(await session?.send({ prompt: "again", timeoutMs: 5000 })).toMatchObject(unavailable);
    const run = { runId: "r", prompt: "hi", tools: [], persist: false, timeoutMs: 5000 };
    expect(await agent.run(run)).toMatchObject(unavailable);
  });
});

describe("codexItemTool", () => {
  it("names items the way Varys names tools", () => {
    expect(codexItemTool({ type: "agentMessage" })).toBeUndefined();
    expect(codexItemTool({ type: "webSearch", query: "weather" })).toMatchObject({
      name: "web_search",
    });
    expect(codexItemTool({ type: "fileChange" })).toEqual({ name: "file_change" });
  });
});

describe("codexTurnReply", () => {
  it("falls back to plain text when the reply isn't the structured one", () => {
    expect(codexTurnReply({ status: "completed" }, "Done.", "t", undefined)).toMatchObject({
      ok: true,
      spoken: "Done.",
      sessionId: "t",
    });
    expect(codexTurnReply({ status: "interrupted" }, undefined, "t", undefined)).toMatchObject({
      error: "cancelled",
    });
  });

  it("goes by Codex's kind of error before its words", () => {
    const error = { message: "Not found", codexErrorInfo: "modelNotFound" };
    expect(codexTurnReply({ status: "failed", error }, undefined, "t", undefined)).toMatchObject({
      ok: false,
      error: "model",
    });
  });
});
