import type {
  AgentReply,
  AgentSession,
  AgentSessionOptions,
  AgentTurn,
  TokenUsage,
} from "../core/providers.js";
import { isRecord, recordOrEmpty } from "../core/unknown.js";
import {
  type CodexOptions,
  codexApproval,
  codexInstructions,
  codexModel,
  codexPolicy,
  codexRunHooks,
  registeredCodexServers,
} from "./codex-args.js";
import { configArgs, sessionHooks, sessionHookTrust } from "./codex-hooks.js";
import { codexMcpToolName, tokenCount } from "./codex-output.js";
import { agentEnvironment } from "./environment.js";
import { checkImage } from "./grants.js";
import { consumeLines, endProgram, programToStart, spawnProgram, stopProgram } from "./process.js";
import {
  classifyFailure,
  createSpokenFieldReader,
  finalReply,
  outputTail,
  replyJsonSchema,
} from "./reply.js";
import { summarizeToolInput } from "./tool-summary.js";
import { restartsTurn, startTurnTimer } from "./turn-timer.js";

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
  /** Starts the turn's time limit over, as a watch does. */
  restart: () => void;
  /** Reads the spoken field out of the reply's JSON as it is written. */
  spoken: ((json: string) => string) | undefined;
  onText: AgentTurn["onText"];
}

/** A turn's time limit and cancel signal, watched from the moment the turn is asked for. */
interface TurnLimit {
  /** Resolves with the reply that ends the turn, once its time is up or it is cancelled. */
  reached: Promise<AgentReply>;
  /** Starts the time over, as a watch does. */
  restart: () => void;
  /** Stops watching. */
  clear: () => void;
}

function watchTurnLimit(timeoutMs: number, signal: AbortSignal | undefined): TurnLimit {
  let clear = () => {};
  let restart = () => {};
  const reached = new Promise<AgentReply>((resolve) => {
    const onAbort = () => resolve({ ok: false, spoken: "", error: "cancelled" });
    const timer = startTurnTimer(timeoutMs, () =>
      resolve({ ok: false, spoken: "", error: "timeout" }),
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted === true) onAbort();
    restart = timer.restart;
    clear = () => {
      timer.clear();
      signal?.removeEventListener("abort", onAbort);
    };
  });
  return { reached, restart, clear };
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
    name = codexMcpToolName(item);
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
  return { name, input: summary };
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
  if (status === "failed" || isRecord(turn.error) || lastMessage === undefined) {
    const failure = recordOrEmpty(turn.error);
    const message = typeof failure.message === "string" ? failure.message : "";
    const details = typeof failure.additionalDetails === "string" ? failure.additionalDetails : "";
    const output = `${message}\n${details}`.trim();
    // Codex says what kind of error it was; the words are only a guess.
    reply.error = failure.codexErrorInfo === "modelNotFound" ? "model" : classifyFailure(output);
    reply.detail = `codex turn ${String(status)}: ${outputTail(output || "no answer")}`;
    return reply;
  }
  return { ...reply, ...finalReply(lastMessage) };
}

function usageBetween(before: Json | undefined, after: Json): TokenUsage {
  const delta = (key: string) => Math.max(0, tokenCount(after[key]) - tokenCount(before?.[key]));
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
  const read = codexPolicy(
    session.tools,
    options.varysMcp,
    registeredCodexServers(options.env ?? process.env),
  );

  let alive = read.ok;
  let current: Turn | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let stderr = "";
  let lines = "";
  let threadId: string | undefined;
  /** The model the thread runs, as Codex says once it starts it. */
  let model: string | undefined = codexModel(session.model, options.model);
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

  const env = agentEnvironment(options.env ?? process.env, session);
  // With the user's tools, the hook that asks out loud before ask-first steps, as in a one-off run.
  const hooks = codexRunHooks(session.tools, options.approveCommand);
  const hookArgs = configArgs(sessionHooks(hooks));
  const program = programToStart(command, [...prefix, ...hookArgs, "app-server"], env);
  const child = read.ok ? spawnProgram(program, { cwd: options.cwd, env }) : undefined;

  const stop = () => {
    if (child !== undefined) stopProgram(child, killGraceMs);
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
    const { message } = recordOrEmpty(response.error);
    return typeof message === "string" ? message : "codex refused";
  };

  /** Starts the process, and the thread: a new one, or the earlier one to pick up. */
  const ready: Promise<string | undefined> = (async () => {
    if (!read.ok || child === undefined) return read.ok ? "codex did not start" : read.reason;
    const init = await request("initialize", { clientInfo, capabilities: null });
    if (init.error !== undefined) return errorText(init);
    write({ method: "initialized" });
    const { policy } = read;
    const approval = codexApproval(policy.approval);
    const config: Json = { ...policy.config };
    if (policy.webSearch !== undefined) config.web_search = policy.webSearch;
    // Codex runs the hook once trusted: it says how, for the hook given to this process.
    const trust =
      hooks.length === 0
        ? undefined
        : await sessionHookTrust(
            async (method, params) => {
              const response = await request(method, params);
              if (response.error !== undefined) throw new Error(errorText(response));
              return response.result;
            },
            options.cwd,
            hooks,
          ).catch(() => undefined);
    if (trust !== undefined) config["hooks.state"] = trust;
    const settings: Json = {
      cwd: options.cwd,
      approvalPolicy: approval.policy,
      ...(approval.reviewer === undefined ? {} : { approvalsReviewer: approval.reviewer }),
      config,
      developerInstructions: codexInstructions(
        session.tools,
        options.language,
        trust !== undefined,
      ),
      sandbox: policy.sandbox,
      model: codexModel(session.model, options.model),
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
    const thread = recordOrEmpty(recordOrEmpty(started.result).thread);
    if (typeof thread.id !== "string") return "codex started no thread";
    threadId = thread.id;
    // Codex's own setting, when Varys sets none.
    const { model: chosen } = recordOrEmpty(started.result);
    if (typeof chosen === "string") model = chosen;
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
    const named = params.turnId ?? recordOrEmpty(params.turn).id;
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
        const call = codexItemTool(recordOrEmpty(params.item));
        if (call === undefined) return;
        if (restartsTurn(call.name)) turn?.restart();
        turn?.onProgress?.({ type: "tool", ...call });
        return;
      }
      case "item/completed": {
        const item = recordOrEmpty(params.item);
        if (item.type === "agentMessage" && typeof item.text === "string" && turnId) {
          lastMessage.set(turnId, item.text);
        }
        return;
      }
      case "thread/tokenUsage/updated": {
        const total = recordOrEmpty(params.tokenUsage).total;
        if (isRecord(total)) totals = total;
        return;
      }
      case "turn/completed": {
        const ended = recordOrEmpty(params.turn);
        const id = typeof ended.id === "string" ? ended.id : undefined;
        const said = id === undefined ? undefined : lastMessage.get(id);
        if (id !== undefined) lastMessage.delete(id);
        if (id !== undefined && stopped.delete(id)) return;
        const usage = totals === undefined ? undefined : usageBetween(turnStartTotals, totals);
        const reply = codexTurnReply(ended, said, threadId, usage);
        if (reply.error === "model" && model !== undefined) reply.model = model;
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

  // Decoded as a stream, so a character cut between two reads arrives whole, not as two halves.
  child?.stdout?.setEncoding("utf8");
  child?.stderr?.setEncoding("utf8");
  child?.stdout?.on("data", (chunk: string) => {
    lines = consumeLines(lines, chunk, (line) => {
      if (!line.startsWith("{")) return;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(message)) return;
      const method = typeof message.method === "string" ? message.method : undefined;
      if (method !== undefined && message.id !== undefined) {
        answerServer(message.id, method);
        return;
      }
      if (method !== undefined) {
        onNotification(method, recordOrEmpty(message.params));
        return;
      }
      if (typeof message.id === "number") {
        const resolve = pending.get(message.id);
        pending.delete(message.id);
        resolve?.(message);
      }
    });
  });
  child?.stderr?.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-maxStderr);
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
  child?.on("exit", () => {
    // A process Codex started can hold its pipes open after it ends, and Node says the session
    // closed only once they are let go: past a grace for the rest of its output, they are.
    const release = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, killGraceMs);
    release.unref();
    child.once("close", () => clearTimeout(release));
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
        const id = recordOrEmpty(recordOrEmpty(response.result).turn).id;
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
        restart: limit.restart,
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
      finishTurn({ ok: false, spoken: "", error: "cancelled" });
      markEnded({
        ok: false,
        spoken: "",
        error: "crash",
        detail: "codex app-server: session closed",
      });
      await endProgram(child, killGraceMs);
    },
  };
}
