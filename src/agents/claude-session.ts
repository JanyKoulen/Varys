import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type {
  AgentReply,
  AgentSession,
  AgentSessionOptions,
  AgentTurn,
  SessionShow,
  ShownChat,
} from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { type ClaudeCodeOptions, claudeCodeArgs } from "./claude-args.js";
import {
  claudeCodeReply,
  claudeToolCalls,
  claudeUsage,
  createClaudeAnswerReader,
} from "./claude-output.js";
import { agentEnvironment } from "./environment.js";
import { consumeLines, isWindows, sendSignal } from "./process.js";

interface Turn {
  resolve: (reply: AgentReply) => void;
  onProgress: AgentTurn["onProgress"];
  /** Reads the answer as it is written, for a turn that wants it. */
  answer: ((line: string) => void) | undefined;
  timer: NodeJS.Timeout;
  signal: AbortSignal | undefined;
  onAbort: () => void;
  /** How much the session held at Claude's last step in this turn, in tokens. */
  context: number | undefined;
  /** Told when Claude Code shortens the session during this turn. */
  onCompacted: (() => void) | undefined;
}

const maxStderr = 64 * 1024;

/** Claude Code's answer to a control request: what it said, or why it refused. */
type ControlAnswer = { ok: true; response: Record<string, unknown> } | { ok: false; error: string };

/** What Varys needs to know about one line of Claude's stream-json output. */
type LineKind =
  | { kind: "result" }
  /** A turn began: Claude sends this before each turn, including ones it starts by itself. */
  | { kind: "turn" }
  | { kind: "control"; requestId: string; answer: ControlAnswer }
  /** A user message, as Claude Code gives it back: Varys's own, or one typed elsewhere. */
  | { kind: "replayed"; text: string }
  /** Claude Code replaced the session's history with a summary. */
  | { kind: "compacted"; contextTokens?: number }
  /** `contextTokens`: how much the session held at one of Claude's steps, when it says. */
  | { kind: "other"; contextTokens?: number };

/** Everything one step of Claude read and wrote, in tokens: what the session holds. */
function contextSize(usage: unknown): number | undefined {
  const used = claudeUsage(usage);
  if (used === undefined) return undefined;
  const total = used.inputTokens + used.cachedTokens + used.outputTokens;
  return total > 0 ? total : undefined;
}

function lineKind(line: string): LineKind {
  if (!line.startsWith("{")) return { kind: "other" };
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return { kind: "other" };
  }
  if (typeof event !== "object" || event === null) return { kind: "other" };
  const record = event as Record<string, unknown>;
  if (record.type === "result") return { kind: "result" };
  if (record.type === "system" && record.subtype === "init") return { kind: "turn" };
  if (record.type === "system" && record.subtype === "compact_boundary") {
    const meta = record.compact_metadata as Record<string, unknown> | undefined;
    const after = meta?.post_tokens;
    return typeof after === "number" && after > 0
      ? { kind: "compacted", contextTokens: after }
      : { kind: "compacted" };
  }
  // A step of the main conversation, not of a helper agent, which has a context of its own.
  if (record.type === "assistant" && record.parent_tool_use_id == null) {
    const message = record.message as Record<string, unknown> | undefined;
    const tokens = contextSize(message?.usage);
    if (tokens !== undefined) return { kind: "other", contextTokens: tokens };
  }
  if (record.type === "control_response") {
    const response = record.response as Record<string, unknown> | undefined;
    if (typeof response?.request_id === "string") {
      const said = response.response;
      return {
        kind: "control",
        requestId: response.request_id,
        answer:
          response.subtype === "success"
            ? {
                ok: true,
                response:
                  typeof said === "object" && said !== null
                    ? (said as Record<string, unknown>)
                    : {},
              }
            : {
                ok: false,
                error: typeof response.error === "string" ? response.error : "refused",
              },
      };
    }
  }
  if (record.type === "user" && record.isReplay === true) {
    const message = record.message as Record<string, unknown> | undefined;
    return { kind: "replayed", text: messageText(message?.content) };
  }
  return { kind: "other" };
}

/** The words of a user message's content: a string, or its text blocks. */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      const part = block as Record<string, unknown> | null;
      return part?.type === "text" && typeof part.text === "string" ? part.text : "";
    })
    .filter((text) => text !== "")
    .join("\n");
}

/** The words Varys sent, as Claude Code gives them back: text only, trimmed. */
function sentText(content: string | unknown[]): string {
  return messageText(content).trim();
}

/** How long a turn Claude started by itself may hold up the next one before it is stopped. */
const unpromptedWaitMs = 60_000;

/** How long shortening the session may take before it is stopped. */
const compactTimeoutMs = 180_000;

/** How long Claude Code may take to say whether the session shows in the Claude app. */
const showTimeoutMs = 30_000;

/** Messages Varys sent that Claude Code hasn't given back yet, at most: older ones are let go. */
const maxUnechoed = 20;

/** Whether the turn was given up; asked again after each wait, since it can happen during one. */
function cancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Waits for `work`, or gives `instead` as soon as `signal` gives up. Once `work` ends, it stops
 * listening: a signal can outlive many waits, and would keep every one of them otherwise.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal, instead: T): Promise<T> {
  if (signal.aborted) return Promise.resolve(instead);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => resolve(instead);
    signal.addEventListener("abort", onAbort, { once: true });
    const done = () => signal.removeEventListener("abort", onAbort);
    work.then(
      (value) => {
        done();
        resolve(value);
      },
      (error: unknown) => {
        done();
        reject(error);
      },
    );
  });
}

/**
 * The user message for a turn. Images go inline, so the agent sees them without a Read call;
 * the session was opened before the frame existed, so it has no permission to read it anyway.
 */
async function messageContent(turn: AgentTurn): Promise<string | unknown[]> {
  const images = turn.images ?? [];
  if (images.length === 0) return turn.prompt;
  const blocks: unknown[] = [];
  for (const image of images) {
    const type = extname(image).toLowerCase() === ".png" ? "image/png" : "image/jpeg";
    const data = (await readFile(image)).toString("base64");
    blocks.push({ type: "image", source: { type: "base64", media_type: type, data } });
  }
  blocks.push({ type: "text", text: turn.prompt });
  return blocks;
}

/**
 * Keeps one `claude -p` process running with stream-json input: each turn is one user message
 * on stdin, answered by one result event. Words can join a running turn. A timeout or cancel
 * stops the turn with Claude Code's own interrupt, so the process stays ready for the next one;
 * only when Claude doesn't confirm the interrupt in time does the process end. Replies Claude
 * gives in turns it starts by itself go to `onUnprompted`.
 *
 * Asked to show the session, it gets the name to show, in Claude Code's own lists and once it is
 * opened in the Claude desktop app. With Remote Control turned on, it is also listed on
 * claude.ai and in the phone app, from the same process, where the user can read along and
 * type in it, and answers still stream as before. A message the user types there is answered
 * there, so its reply goes to `onUnprompted` marked as typed.
 */
export function openClaudeCodeSession(
  options: ClaudeCodeOptions,
  session: AgentSessionOptions,
): AgentSession {
  const command = options.command ?? "claude";
  const prefix = options.commandArgs ?? [];
  const killGraceMs = options.killGraceMs ?? 5000;
  const built = claudeCodeArgs(
    {
      runId: session.runId,
      prompt: "",
      tools: session.tools,
      persist: true,
      timeoutMs: 0,
      ...(session.resumeSessionId === undefined
        ? {}
        : { resumeSessionId: session.resumeSessionId }),
      ...(session.forkSession === true ? { forkSession: true } : {}),
      ...(session.model === undefined ? {} : { model: session.model }),
      ...(session.maxTurns === undefined ? {} : { maxTurns: session.maxTurns }),
      // Streams events, which a long-lived session needs anyway, with the answer as it is
      // written for turns that want it.
      onProgress: () => {},
      onText: () => {},
    },
    options,
  );

  /** Listed through Remote Control too, which the user turns on. */
  const show: SessionShow | undefined = options.remoteControl === true ? session.show : undefined;
  let alive = built.ok;
  let current: Turn | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  /**
   * What Claude wrote to stderr since the current turn was sent, at most the last 64 KB. Only
   * that says why the turn failed: an older warning, e.g. a rate limit, may long be over.
   */
  let stderr = "";
  let lines = "";
  /** Whether any turn was sent yet: only after that can Claude start a turn by itself. */
  let sentAny = false;
  /** A turn was sent and Claude hasn't said it began yet. */
  let awaitingStart = false;
  /**
   * A turn Claude started by itself, which the next turn waits for. `typed` holds what the user
   * typed in the Claude app, when that started it.
   */
  let unprompted: { done: Promise<void>; end: () => void; typed?: string } | undefined;
  /** The words of messages Varys sent that Claude Code hasn't given back yet, oldest first. */
  const unechoed: string[] = [];
  /**
   * Set by an interrupt: a result that comes before the next turn begins belongs to the
   * interrupted turn and is dropped.
   */
  let dropResult = false;
  /** Resolves once the last interrupt was confirmed, or the process was ended instead. */
  let settled: Promise<void> = Promise.resolve();
  /** Control requests waiting for Claude Code's answer, by id. */
  const controls = new Map<string, (answer: ControlAnswer) => void>();
  let requests = 0;

  const finishTurn = (reply: AgentReply) => {
    const turn = current;
    if (turn === undefined) return;
    current = undefined;
    clearTimeout(turn.timer);
    turn.signal?.removeEventListener("abort", turn.onAbort);
    turn.resolve(
      turn.context === undefined || reply.contextTokens !== undefined
        ? reply
        : { ...reply, contextTokens: turn.context },
    );
  };

  const child = built.ok
    ? spawn(
        command,
        [
          ...prefix,
          ...built.args,
          "--input-format",
          "stream-json",
          // Gives back every user message, so one typed in the Claude app is told from Varys's.
          ...(show === undefined ? [] : ["--replay-user-messages"]),
        ],
        {
          cwd: options.cwd,
          env: agentEnvironment(options.env ?? process.env, session.runId, {
            CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "5000",
          }),
          stdio: ["pipe", "pipe", "pipe"],
          detached: !isWindows,
          windowsHide: true,
        },
      )
    : undefined;

  const stop = () => {
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
    sendSignal(child, "SIGTERM");
    setTimeout(() => sendSignal(child, "SIGKILL"), killGraceMs).unref();
  };

  const write = (message: unknown) => {
    child?.stdin?.write(`${JSON.stringify(message)}\n`);
  };

  /** Sends one user message, and remembers its words to tell it apart when it comes back. */
  const sendUser = (content: string | unknown[]) => {
    if (show !== undefined) {
      unechoed.push(sentText(content));
      if (unechoed.length > maxUnechoed) unechoed.shift();
    }
    write({ type: "user", message: { role: "user", content } });
  };

  /** Sends a control request; `onAnswer` gets Claude Code's answer, or an error once it ends. */
  const control = (
    request: Record<string, unknown>,
    onAnswer?: (answer: ControlAnswer) => void,
  ) => {
    requests += 1;
    const id = `varys-${String(request.subtype)}-${requests}`;
    if (onAnswer !== undefined) controls.set(id, onAnswer);
    write({ type: "control_request", request_id: id, request });
    return id;
  };

  /**
   * Stops whatever Claude is doing with its own interrupt, which keeps the process. If Claude
   * doesn't confirm it in time, the process ends instead.
   */
  const interrupt = () => {
    if (!alive || child === undefined) return;
    dropResult = true;
    settled = new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const id = control({ subtype: "interrupt" }, (answer) => {
        clearTimeout(timer);
        if (!answer.ok) {
          alive = false;
          stop();
        }
        resolve();
      });
      timer = setTimeout(() => {
        controls.delete(id);
        alive = false;
        stop();
        resolve();
      }, killGraceMs);
      timer.unref();
    });
  };

  const endUnprompted = () => {
    const turn = unprompted;
    unprompted = undefined;
    turn?.end();
  };

  const startUnprompted = (typed: string | undefined) => {
    let end = () => {};
    const done = new Promise<void>((resolve) => {
      end = resolve;
    });
    unprompted = { done, end, ...(typed === undefined ? {} : { typed }) };
  };

  /**
   * A user message Claude Code gave back: Varys's own, or one the user typed in the Claude app,
   * which starts a turn of its own there. A note Claude Code adds by itself, e.g. that work in
   * the background finished, is neither.
   */
  const replayed = (text: string) => {
    const words = text.trim();
    const own = unechoed.indexOf(words);
    if (own !== -1) {
      unechoed.splice(own, 1);
      return;
    }
    if (words === "" || words.startsWith("<") || current !== undefined) return;
    // Its turn may have begun already, or begins next.
    if (unprompted !== undefined) unprompted.typed ??= words;
    else startUnprompted(words);
  };

  const reply = (line: string) =>
    claudeCodeReply({
      exitCode: 0,
      signal: null,
      stdout: line,
      stderr: "",
      timedOut: false,
      aborted: false,
    });

  // Decoded as a stream, so a character cut between two reads arrives whole, not as two halves.
  child?.stdout?.setEncoding("utf8");
  child?.stderr?.setEncoding("utf8");
  child?.stdout?.on("data", (chunk: string) => {
    lines = consumeLines(lines, chunk, (line) => {
      const kind = lineKind(line);
      if (kind.kind === "control") {
        const answered = controls.get(kind.requestId);
        controls.delete(kind.requestId);
        answered?.(kind.answer);
        return;
      }
      if (kind.kind === "replayed") {
        replayed(kind.text);
        return;
      }
      if (kind.kind === "turn") {
        if (awaitingStart) {
          awaitingStart = false;
          // A turn stopped before it began still begins; its result is dropped.
          if (current !== undefined) dropResult = false;
          return;
        }
        dropResult = false;
        if (current === undefined && unprompted === undefined && sentAny) {
          startUnprompted(undefined);
        }
        return;
      }
      const turn = current;
      if (kind.kind === "compacted") {
        if (turn === undefined || unprompted !== undefined) return;
        turn.onCompacted?.();
        // Unknown until Claude's next step says, when Claude Code didn't give the new size.
        turn.context = kind.contextTokens;
        return;
      }
      if (
        kind.kind === "other" &&
        kind.contextTokens !== undefined &&
        turn !== undefined &&
        unprompted === undefined
      ) {
        turn.context = kind.contextTokens;
      }
      if (kind.kind === "result") {
        if (dropResult) {
          dropResult = false;
          return;
        }
        if (turn !== undefined && unprompted === undefined) {
          finishTurn(reply(line));
          return;
        }
        const typed = unprompted?.typed;
        endUnprompted();
        const said = reply(line);
        if (typed !== undefined) session.onUnprompted?.(said, typed);
        else if (said.spoken !== "" || !said.ok) session.onUnprompted?.(said);
        return;
      }
      if (turn === undefined || unprompted !== undefined) return;
      turn.answer?.(line);
      for (const call of claudeToolCalls(line)) turn.onProgress?.({ type: "tool", ...call });
    });
  });
  child?.stderr?.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-maxStderr);
  });
  child?.stdin?.on("error", () => {});
  child?.on("error", (error: NodeJS.ErrnoException) => {
    alive = false;
    endUnprompted();
    finishTurn(
      claudeCodeReply({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr,
        timedOut: false,
        aborted: false,
        spawnError: error,
      }),
    );
  });
  child?.on("exit", () => {
    alive = false;
    // Node says the session closed only once every holder of its pipes lets go, and a process
    // Claude started can hold them for as long as it lives. What Claude wrote before it ended
    // has come by the end of the grace; then the pipes are let go, which closes the session.
    const release = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, killGraceMs);
    release.unref();
    child.once("close", () => clearTimeout(release));
  });
  child?.on("close", (code, signal) => {
    alive = false;
    endUnprompted();
    const waiting = [...controls.values()];
    controls.clear();
    for (const answered of waiting) answered({ ok: false, error: "the session ended" });
    finishTurn(
      claudeCodeReply({
        exitCode: code,
        signal,
        stdout: lines,
        stderr,
        timedOut: false,
        aborted: false,
      }),
    );
  });

  /**
   * Lists the session in the Claude app with Claude's Remote Control, under its name, and tells
   * where. A chat from an earlier process comes back as the same entry, or else as a new one.
   */
  const showInApp = (wanted: SessionShow, rejoin: string | undefined) => {
    let told = false;
    let timer: NodeJS.Timeout | undefined;
    const tell = (shown: ShownChat) => {
      if (told) return;
      told = true;
      clearTimeout(timer);
      wanted.onShown?.(shown);
    };
    const id = control(
      {
        subtype: "remote_control",
        enabled: true,
        name: wanted.name,
        // Kept in the list after this process ends, so the next one rejoins it.
        keep_session_on_exit: true,
        ...(rejoin === undefined ? {} : { reattach_session_id: rejoin }),
      },
      (answer) => {
        if (!answer.ok) {
          if (rejoin !== undefined && alive) {
            clearTimeout(timer);
            told = true;
            showInApp(wanted, undefined);
            return;
          }
          tell({ ok: false, reason: answer.error });
          return;
        }
        const url = answer.response.session_url;
        const remote = answer.response.bridge_session_id;
        tell(
          typeof url === "string" && typeof remote === "string" && url !== "" && remote !== ""
            ? { ok: true, id: remote, url }
            : { ok: false, reason: "Claude Code didn't say where the chat is" },
        );
      },
    );
    timer = setTimeout(() => {
      controls.delete(id);
      tell({ ok: false, reason: "Claude Code didn't answer in time" });
    }, showTimeoutMs);
    timer.unref();
  };

  if (session.show !== undefined && child !== undefined) {
    // Its title in Claude Code's lists and the desktop app, never the first words of a request.
    control({ subtype: "rename_session", title: session.show.name, source: "host" });
    if (show !== undefined) showInApp(show, show.rejoin);
  }

  /**
   * Waits for a turn Claude started by itself; one that runs too long is stopped. One the user
   * typed in the Claude app is theirs, and never stopped: Varys waits, unless `signal` gives up.
   */
  const waitForUnprompted = async (signal: AbortSignal | undefined) => {
    const turn = unprompted;
    if (turn === undefined) return;
    if (turn.typed !== undefined) {
      return signal === undefined ? turn.done : untilAborted(turn.done, signal, undefined);
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), unpromptedWaitMs);
      timer.unref();
    });
    const outcome = await Promise.race([turn.done.then(() => "done" as const), late]);
    clearTimeout(timer);
    if (outcome === "late" && unprompted === turn) {
      endUnprompted();
      interrupt();
      await settled;
    }
  };

  const runTurn = async (
    turn: AgentTurn,
    signal: AbortSignal | undefined,
    onCompacted?: () => void,
  ): Promise<AgentReply> => {
    if (!built.ok) {
      return { ok: false, spoken: "", error: "denied", detail: built.reason };
    }
    await settled;
    await waitForUnprompted(signal);
    if (!alive || child === undefined) {
      return { ok: false, spoken: "", error: "crash", detail: "session ended" };
    }
    if (cancelled(signal)) {
      return { ok: false, spoken: "", error: "cancelled" };
    }
    let content: string | unknown[] = turn.prompt;
    try {
      content = await messageContent(turn);
    } catch (error) {
      const detail = errorMessage(error);
      return {
        ok: false,
        spoken: "",
        error: "crash",
        detail: `could not read an image: ${detail}`,
      };
    }
    if (!alive) {
      return { ok: false, spoken: "", error: "crash", detail: "session ended" };
    }
    // Cancelled while its images were read: a listener added now would never be called.
    if (cancelled(signal)) {
      return { ok: false, spoken: "", error: "cancelled" };
    }
    return new Promise((resolve) => {
      const end = (reply: AgentReply) => {
        finishTurn(reply);
        // The turn may still be running inside Claude: stop it, and keep the process if Claude
        // confirms. The next turn waits for that.
        interrupt();
      };
      current = {
        resolve,
        onProgress: turn.onProgress,
        answer: turn.onText === undefined ? undefined : createClaudeAnswerReader(turn.onText),
        timer: setTimeout(() => end({ ok: false, spoken: "", error: "timeout" }), turn.timeoutMs),
        signal,
        onAbort: () => end({ ok: false, spoken: "", error: "cancelled" }),
        onCompacted,
        context: undefined,
      };
      signal?.addEventListener("abort", current.onAbort, { once: true });
      turn.onProgress?.({ type: "started" });
      sentAny = true;
      awaitingStart = true;
      stderr = "";
      sendUser(content);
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
      if (!alive || current === undefined || prompt.trim() === "") return false;
      sendUser(prompt);
      return true;
    },
    compact(focus, signal) {
      // Claude Code's own /compact, sent like any message: it keeps the session id and says
      // when it is done with a compact boundary, then an empty result.
      let compacted = false;
      const done = queue.then(() =>
        runTurn(
          { prompt: `/compact ${focus.replace(/\s+/g, " ").trim()}`, timeoutMs: compactTimeoutMs },
          signal,
          () => {
            compacted = true;
          },
        ),
      );
      queue = done.catch(() => {});
      const result = done.then(
        (reply) => compacted && (reply.ok || reply.error === undefined),
        () => false,
      );
      // Stopped while still waiting its turn: it says so at once, and never starts.
      return signal === undefined ? result : untilAborted(result, signal, false);
    },
    async close() {
      if (child === undefined) return;
      const exited = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once("close", () => resolve());
      });
      alive = false;
      finishTurn({ ok: false, spoken: "", error: "cancelled" });
      child.stdin?.end();
      const kill = setTimeout(stop, killGraceMs);
      kill.unref();
      await exited;
      clearTimeout(kill);
    },
  };
}
