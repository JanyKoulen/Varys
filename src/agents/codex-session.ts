import { spawn } from "node:child_process";
import type {
  AgentProgress,
  AgentReply,
  AgentSession,
  AgentSessionOptions,
  AgentTurn,
  TokenUsage,
} from "../core/providers.js";
import { type CodexOptions, codexPolicy } from "./codex.js";
import { agentEnvironment } from "./environment.js";
import { checkImage } from "./grants.js";
import { consumeLines, isWindows, sendSignal } from "./process.js";
import {
  clampSpoken,
  classifyFailure,
  createSpokenFieldReader,
  outputTail,
  parseStructuredReply,
  replyInstructionsIn,
  replyJsonSchema,
} from "./reply.js";
import { summarizeToolInput } from "./tool-summary.js";

/**
 * Drives `codex app-server`, Codex's JSON-RPC protocol over stdio, so one Codex process and
 * thread stay up between turns, as the Claude session does. Each turn is `turn/start`; words
 * said while it runs join it with `turn/steer`; a timeout or cancel stops it with
 * `turn/interrupt`, which keeps the process. Only when Codex doesn't confirm in time does the
 * process end.
 */

type Json = Record<string, unknown>;

interface Turn {
  resolve: (reply: AgentReply) => void;
  /** Codex's id for the turn, once `turn/start` has answered. */
  id?: string;
  onProgress: AgentTurn["onProgress"];
  /** Reads the spoken field out of the reply's JSON as it is written. */
  spoken: ((json: string) => string) | undefined;
  onText: AgentTurn["onText"];
}

/** A turn's time limit and cancel signal, watched from the moment the turn is asked for. */
interface TurnLimit {
  /** Resolves with the reply that ends the turn, once its time is up or it is cancelled. */
  reached: Promise<AgentReply>;
  /** Stops watching. */
  clear: () => void;
}

function watchTurnLimit(timeoutMs: number, signal: AbortSignal | undefined): TurnLimit {
  let clear = () => {};
  const reached = new Promise<AgentReply>((resolve) => {
    const onAbort = () => resolve({ ok: false, spoken: "", error: "cancelled" });
    const timer = setTimeout(() => resolve({ ok: false, spoken: "", error: "timeout" }), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted === true) onAbort();
    clear = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
  });
  return { reached, clear };
}

const maxStderr = 64 * 1024;
const clientInfo = { name: "varys", title: "Varys", version: "0" };
/** What Codex's own notes say about items that aren't the agent using a tool. */
const notTools = new Set([
  "userMessage",
  "agentMessage",
  "reasoning",
  "plan",
  "hookPrompt",
  "contextCompaction",
  "enteredReviewMode",
  "exitedReviewMode",
]);

function record(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null ? (value as Json) : undefined;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * The tool an `item/started` item is, named the way Varys names Claude's tools where it can:
 * an MCP call as `mcp__<server>__<tool>`, so "how's it going?" can say what the task is doing.
 */
export function codexItemTool(item: Json): { name: string; input?: string } | undefined {
  const type = item.type;
  if (typeof type !== "string" || notTools.has(type)) return undefined;
  let name: string;
  let input: unknown;
  if (type === "mcpToolCall") {
    const server = typeof item.server === "string" ? item.server : "mcp";
    name = `mcp__${server}__${typeof item.tool === "string" ? item.tool : "tool"}`;
    input = item.arguments;
  } else if (type === "commandExecution") {
    name = "shell";
    input = item.command;
  } else if (type === "webSearch") {
    name = "web_search";
    input = item.query;
  } else if (type === "fileChange") {
    name = "file_change";
  } else {
    name = type;
  }
  const summary = summarizeToolInput(input);
  return { name, ...(summary === undefined ? {} : { input: summary }) };
}

/** The reply for a finished turn, from its status and the last thing the agent wrote. */
export function codexTurnReply(
  turn: Json,
  lastMessage: string | undefined,
  threadId: string | undefined,
  usage: TokenUsage | undefined,
): AgentReply {
  const reply: AgentReply = { ok: false, spoken: "" };
  if (threadId !== undefined) reply.sessionId = threadId;
  if (usage !== undefined) reply.usage = usage;
  const status = turn.status;
  if (status === "interrupted") return { ...reply, error: "cancelled" };
  const failure = record(turn.error);
  if (status === "failed" || failure !== undefined || lastMessage === undefined) {
    const message = typeof failure?.message === "string" ? failure.message : "";
    const details = typeof failure?.additionalDetails === "string" ? failure.additionalDetails : "";
    const output = `${message}\n${details}`.trim();
    reply.error = classifyFailure(output);
    reply.detail = `codex turn ${String(status)}: ${outputTail(output || "no answer")}`;
    return reply;
  }
  const structured = parseStructuredReply(lastMessage);
  if (structured !== undefined) {
    reply.ok = structured.ok;
    reply.spoken = clampSpoken(structured.spoken);
  } else {
    reply.ok = lastMessage.trim() !== "";
    reply.spoken = clampSpoken(lastMessage);
  }
  return reply;
}

function usageBetween(before: Json | undefined, after: Json): TokenUsage {
  const delta = (key: string) => Math.max(0, count(after[key]) - count(before?.[key]));
  // Codex counts cached input inside inputTokens.
  const cached = delta("cachedInputTokens");
  return {
    inputTokens: Math.max(0, delta("inputTokens") - cached),
    cachedTokens: cached,
    outputTokens: delta("outputTokens"),
  };
}

export function openCodexSession(
  options: CodexOptions,
  session: AgentSessionOptions,
): AgentSession {
  const command = options.command ?? "codex";
  const prefix = options.commandArgs ?? [];
  const killGraceMs = options.killGraceMs ?? 5000;
  const read = codexPolicy(session.tools);

  let alive = read.ok;
  let current: Turn | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let stderr = "";
  let lines = "";
  let threadId: string | undefined;
  /** The thread's token totals as of the last update, to count each turn's share. */
  let totals: Json | undefined;
  /** Totals when the current turn began. */
  let turnStartTotals: Json | undefined;
  /** The last agent message of each turn, by turn id. */
  const lastMessage = new Map<string, string>();
  /** Turns Varys stopped, whose end is not a reply to anything. */
  const stopped = new Set<string>();
  /** Resolves once the last interrupt was confirmed, or the process was ended instead. */
  let settled: Promise<void> = Promise.resolve();
  let requests = 0;
  const pending = new Map<number, (message: Json) => void>();
  /** Why the session ended, said to every turn asked for after, such as Codex not installed. */
  let endReply: AgentReply | undefined;

  /** Marks the session over; the first reason given is the one kept. */
  const markEnded = (reply: AgentReply) => {
    alive = false;
    endReply ??= reply;
  };

  /** The reply for a turn asked of a session that has ended. */
  const endedReply = (): AgentReply => ({
    ...(endReply ?? { ok: false, spoken: "", error: "crash", detail: "session ended" }),
  });

  const finishTurn = (reply: AgentReply) => {
    const turn = current;
    if (turn === undefined) return;
    current = undefined;
    turn.resolve(reply);
  };

  const child = read.ok
    ? spawn(command, [...prefix, "app-server"], {
        cwd: options.cwd,
        env: agentEnvironment(options.env ?? process.env, session.runId),
        stdio: ["pipe", "pipe", "pipe"],
        detached: !isWindows,
        windowsHide: true,
      })
    : undefined;

  const stop = () => {
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
    sendSignal(child, "SIGTERM");
    setTimeout(() => sendSignal(child, "SIGKILL"), killGraceMs).unref();
  };

  /** Ends the session for good, when Codex stops answering the way it should. */
  const quit = (detail: string) => {
    markEnded({ ok: false, spoken: "", error: "crash", detail: `codex app-server: ${detail}` });
    stop();
  };

  const write = (message: Json) => {
    child?.stdin?.write(`${JSON.stringify(message)}\n`);
  };

  /** Sends a request; resolves with the whole response, `error` included. */
  const request = (method: string, params: Json): Promise<Json> => {
    requests += 1;
    const id = requests;
    return new Promise((resolve) => {
      if (!alive) {
        resolve({ error: { message: "session ended" } });
        return;
      }
      pending.set(id, resolve);
      write({ id, method, params });
    });
  };

  const errorText = (response: Json) => {
    const error = record(response.error);
    return typeof error?.message === "string" ? error.message : "codex refused";
  };

  /** Starts the process, and the thread: a new one, or the earlier one to pick up. */
  const ready: Promise<string | undefined> = (async () => {
    if (!read.ok || child === undefined) return read.ok ? "codex did not start" : read.reason;
    const init = await request("initialize", { clientInfo, capabilities: null });
    if (init.error !== undefined) return errorText(init);
    write({ method: "initialized" });
    const { policy } = read;
    const config: Json = { ...policy.config };
    if (policy.webSearch !== undefined) config.web_search = policy.webSearch;
    const settings: Json = {
      cwd: options.cwd,
      approvalPolicy: "never",
      config,
      developerInstructions: replyInstructionsIn(options.language),
      ...(policy.sandbox === undefined ? {} : { sandbox: policy.sandbox }),
      ...((session.model ?? options.model) === undefined
        ? {}
        : { model: session.model ?? options.model }),
    };
    const resume = session.resumeSessionId;
    let started =
      resume === undefined
        ? await request("thread/start", settings)
        : await request("thread/resume", { ...settings, threadId: resume });
    // An earlier thread that is gone: start a new one rather than fail the request.
    if (started.error !== undefined && resume !== undefined && alive) {
      started = await request("thread/start", settings);
    }
    if (started.error !== undefined) return errorText(started);
    const thread = record(record(started.result)?.thread);
    if (typeof thread?.id !== "string") return "codex started no thread";
    threadId = thread.id;
    return undefined;
  })();

  /** Answers a request from Codex. With approvals off it shouldn't ask; if it does, no. */
  const answerServer = (id: unknown, method: string) => {
    if (/requestApproval$|Approval$/.test(method)) {
      write({ id, result: { decision: "decline" } });
      return;
    }
    write({ id, error: { code: -32601, message: "Varys can't answer this" } });
  };

  const onNotification = (method: string, params: Json) => {
    const named = params.turnId ?? record(params.turn)?.id;
    const turnId = typeof named === "string" ? named : undefined;
    const turn = current;
    // Codex tells of the turn before it answers `turn/start`: the first news of a turn that
    // isn't one Varys stopped is the current turn's.
    if (
      turn !== undefined &&
      turn.id === undefined &&
      turnId !== undefined &&
      !stopped.has(turnId)
    ) {
      turn.id = turnId;
    }
    const ours = turn !== undefined && turnId !== undefined && turnId === turn.id;
    switch (method) {
      case "item/agentMessage/delta": {
        if (!ours || turn?.spoken === undefined || typeof params.delta !== "string") return;
        const text = turn.spoken(params.delta);
        if (text !== "") turn.onText?.(text);
        return;
      }
      case "item/started": {
        if (!ours) return;
        const item = record(params.item);
        const call = item === undefined ? undefined : codexItemTool(item);
        if (call !== undefined) turn?.onProgress?.({ type: "tool", ...call } as AgentProgress);
        return;
      }
      case "item/completed": {
        const item = record(params.item);
        if (item?.type === "agentMessage" && typeof item.text === "string" && turnId) {
          lastMessage.set(turnId, item.text);
        }
        return;
      }
      case "thread/tokenUsage/updated": {
        const total = record(record(params.tokenUsage)?.total);
        if (total !== undefined) totals = total;
        return;
      }
      case "turn/completed": {
        const ended = record(params.turn) ?? {};
        const id = typeof ended.id === "string" ? ended.id : undefined;
        const said = id === undefined ? undefined : lastMessage.get(id);
        if (id !== undefined) lastMessage.delete(id);
        if (id !== undefined && stopped.delete(id)) return;
        const usage = totals === undefined ? undefined : usageBetween(turnStartTotals, totals);
        const reply = codexTurnReply(ended, said, threadId, usage);
        if (turn !== undefined && (turn.id === undefined || turn.id === id)) {
          finishTurn(reply);
          return;
        }
        // A turn Codex ran by itself: say what it came to, like Claude's background replies.
        if (reply.spoken !== "" || !reply.ok) session.onUnprompted?.(reply);
        return;
      }
      default:
        return;
    }
  };

  child?.stdout?.on("data", (chunk: Buffer) => {
    lines = consumeLines(lines, chunk.toString("utf8"), (line) => {
      if (!line.startsWith("{")) return;
      let message: Json | undefined;
      try {
        message = record(JSON.parse(line));
      } catch {
        return;
      }
      if (message === undefined) return;
      const method = typeof message.method === "string" ? message.method : undefined;
      if (method !== undefined && message.id !== undefined) {
        answerServer(message.id, method);
        return;
      }
      if (method !== undefined) {
        onNotification(method, record(message.params) ?? {});
        return;
      }
      if (typeof message.id === "number") {
        const resolve = pending.get(message.id);
        pending.delete(message.id);
        resolve?.(message);
      }
    });
  });
  child?.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-maxStderr);
  });
  child?.stdin?.on("error", () => {});
  const ended = (reply: AgentReply) => {
    markEnded(reply);
    for (const resolve of [...pending.values()]) resolve({ error: { message: "session ended" } });
    pending.clear();
    finishTurn(reply);
  };
  child?.on("error", (error: NodeJS.ErrnoException) => {
    const missing = error.code === "ENOENT";
    ended({
      ok: false,
      spoken: "",
      error: "unavailable",
      detail: missing ? "codex was not found on PATH" : error.message,
    });
  });
  child?.on("close", (code, signal) => {
    ended({
      ok: false,
      spoken: "",
      error: classifyFailure(stderr) === "auth" ? "auth" : "crash",
      detail: `codex app-server exited with ${code ?? signal}: ${outputTail(stderr)}`,
    });
  });

  /**
   * Stops a turn Varys gave up on with Codex's own interrupt, which keeps the process. The
   * turn may not have started yet: Codex has `killGraceMs` from now to start it and confirm the
   * interrupt, or the process ends instead. The next turn waits for this.
   */
  const interrupt = (started: Promise<string | undefined>) => {
    settled = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        quit("a stopped turn didn't stop in time");
        resolve();
      }, killGraceMs);
      timer.unref();
      void started.then(askToStop).then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  /** Asks Codex to stop a turn it started; ends the process if Codex says no. */
  const askToStop = async (turnId: string | undefined) => {
    if (!alive || threadId === undefined || turnId === undefined) return;
    stopped.add(turnId);
    const response = await request("turn/interrupt", { threadId, turnId });
    // "No active turn": it had already ended, which is fine.
    if (response.error !== undefined && alive && !/no active turn/i.test(errorText(response))) {
      quit(`couldn't stop a turn: ${errorText(response)}`);
    }
  };

  /** Why no turn can start, once Codex is ready for one; undefined when one can. */
  const readyForTurn = async (): Promise<AgentReply | undefined> => {
    const problem = await ready;
    // Whatever ended the session says best why, e.g. that codex isn't installed.
    if (!alive) return endedReply();
    if (problem !== undefined) {
      return {
        ok: false,
        spoken: "",
        error: classifyFailure(problem),
        detail: `codex app-server: ${problem}`,
      };
    }
    await settled;
    if (!alive || threadId === undefined) return endedReply();
    return undefined;
  };

  const runTurn = async (turn: AgentTurn, signal: AbortSignal | undefined): Promise<AgentReply> => {
    if (!read.ok) return { ok: false, spoken: "", error: "denied", detail: read.reason };
    // The time limit and the cancel count from now, not from when Codex is ready: a Codex that
    // never answers must not hold this turn, nor every turn queued behind it.
    const limit = watchTurnLimit(turn.timeoutMs, signal);
    try {
      const blocked = await Promise.race([readyForTurn(), limit.reached]);
      if (blocked?.error === "timeout" && threadId === undefined && alive) {
        // A whole turn's time without a thread: Codex won't start one now. Ending the process
        // lets the next turn find the session gone, and open another.
        quit("didn't start in time");
      }
      if (blocked !== undefined) return blocked;
      return await startTurn(turn, limit);
    } finally {
      limit.clear();
    }
  };

  /** Runs the turn on Codex's thread; resolves once it ends, or the limit ends it first. */
  const startTurn = (turn: AgentTurn, limit: TurnLimit): Promise<AgentReply> => {
    const images = turn.images ?? [];
    for (const image of images) {
      const bad = checkImage(image, options.cwd);
      if (bad !== undefined) {
        return Promise.resolve({ ok: false, spoken: "", error: "denied", detail: bad });
      }
    }
    const input = [
      ...images.map((path) => ({ type: "localImage", path })),
      { type: "text", text: turn.prompt, text_elements: [] },
    ];
    const thread = threadId;
    return new Promise((resolve) => {
      let mine: Turn | undefined;
      // Codex's id for the turn, once it has started it; undefined if it didn't.
      const started = request("turn/start", {
        threadId: thread,
        input,
        outputSchema: replyJsonSchema,
      }).then((response) => {
        const id = record(record(response.result)?.turn)?.id;
        if (typeof id === "string") {
          if (mine !== undefined) mine.id = id;
          return id;
        }
        if (mine !== undefined && current === mine) {
          const text = errorText(response);
          finishTurn({
            ok: false,
            spoken: "",
            error: alive ? classifyFailure(text) : "crash",
            detail: `codex turn/start: ${text}`,
          });
        }
        return undefined;
      });
      mine = {
        resolve,
        onProgress: turn.onProgress,
        spoken: turn.onText === undefined ? undefined : createSpokenFieldReader(),
        onText: turn.onText,
      };
      current = mine;
      turnStartTotals = totals;
      void limit.reached.then((reply) => {
        if (current !== mine) return;
        finishTurn(reply);
        // The turn may still be running inside Codex: stop it there too.
        interrupt(started);
      });
      turn.onProgress?.({ type: "started" });
    });
  };

  return {
    get alive() {
      return alive;
    },
    send(turn, signal) {
      const reply = queue.then(() => runTurn(turn, signal));
      queue = reply.catch(() => {});
      return reply;
    },
    steer(prompt) {
      const turn = current;
      if (!alive || threadId === undefined || turn?.id === undefined || prompt.trim() === "") {
        return false;
      }
      void request("turn/steer", {
        threadId,
        expectedTurnId: turn.id,
        input: [{ type: "text", text: prompt, text_elements: [] }],
      });
      return true;
    },
    async close() {
      if (child === undefined) return;
      const exited = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once("close", () => resolve());
      });
      finishTurn({ ok: false, spoken: "", error: "cancelled" });
      markEnded({
        ok: false,
        spoken: "",
        error: "crash",
        detail: "codex app-server: session closed",
      });
      child.stdin?.end();
      const kill = setTimeout(stop, killGraceMs);
      kill.unref();
      await exited;
      clearTimeout(kill);
    },
  };
}
