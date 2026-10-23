import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type {
  AgentReply,
  AgentSession,
  AgentSessionOptions,
  AgentTurn,
} from "../core/providers.js";
import {
  type ClaudeCodeOptions,
  claudeCodeArgs,
  claudeCodeReply,
  claudeToolCalls,
  createClaudeAnswerReader,
} from "./claude-code.js";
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
}

const maxStderr = 64 * 1024;

function isResult(line: string): boolean {
  if (!line.startsWith("{")) return false;
  try {
    const event: unknown = JSON.parse(line);
    return (
      typeof event === "object" && event !== null && "type" in event && event.type === "result"
    );
  } catch {
    return false;
  }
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
 * on stdin, answered by one result event. A timeout or cancel ends the process; the caller
 * opens a new session that resumes the same conversation.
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
      ...(session.model === undefined ? {} : { model: session.model }),
      ...(session.maxTurns === undefined ? {} : { maxTurns: session.maxTurns }),
      // Streams events, which a long-lived session needs anyway, with the answer as it is
      // written for turns that want it.
      onProgress: () => {},
      onText: () => {},
    },
    options,
  );

  let alive = built.ok;
  let current: Turn | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let stderr = "";
  let lines = "";

  const finishTurn = (reply: AgentReply) => {
    const turn = current;
    if (turn === undefined) return;
    current = undefined;
    clearTimeout(turn.timer);
    turn.signal?.removeEventListener("abort", turn.onAbort);
    turn.resolve(reply);
  };

  const child = built.ok
    ? spawn(command, [...prefix, ...built.args, "--input-format", "stream-json"], {
        cwd: options.cwd,
        env: agentEnvironment(options.env ?? process.env, session.runId, {
          CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "5000",
        }),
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

  child?.stdout?.on("data", (chunk: Buffer) => {
    lines = consumeLines(lines, chunk.toString("utf8"), (line) => {
      const turn = current;
      if (turn === undefined) return;
      turn.answer?.(line);
      for (const call of claudeToolCalls(line)) turn.onProgress?.({ type: "tool", ...call });
      if (isResult(line)) {
        const reply = claudeCodeReply({
          exitCode: 0,
          signal: null,
          stdout: line,
          stderr: "",
          timedOut: false,
          aborted: false,
        });
        finishTurn(reply);
      }
    });
  });
  child?.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-maxStderr);
  });
  child?.stdin?.on("error", () => {});
  child?.on("error", (error: NodeJS.ErrnoException) => {
    alive = false;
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
  child?.on("close", (code, signal) => {
    alive = false;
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

  const runTurn = async (turn: AgentTurn, signal: AbortSignal | undefined): Promise<AgentReply> => {
    if (!built.ok) {
      return Promise.resolve({ ok: false, spoken: "", error: "denied", detail: built.reason });
    }
    if (!alive || child === undefined) {
      return Promise.resolve({ ok: false, spoken: "", error: "crash", detail: "session ended" });
    }
    if (signal?.aborted === true) {
      return Promise.resolve({ ok: false, spoken: "", error: "cancelled" });
    }
    let content: string | unknown[] = turn.prompt;
    try {
      content = await messageContent(turn);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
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
    return new Promise((resolve) => {
      const end = (reply: AgentReply) => {
        finishTurn(reply);
        // The turn may still be running inside Claude; only a new process is safe to reuse.
        alive = false;
        stop();
      };
      current = {
        resolve,
        onProgress: turn.onProgress,
        answer: turn.onText === undefined ? undefined : createClaudeAnswerReader(turn.onText),
        timer: setTimeout(() => end({ ok: false, spoken: "", error: "timeout" }), turn.timeoutMs),
        signal,
        onAbort: () => end({ ok: false, spoken: "", error: "cancelled" }),
      };
      signal?.addEventListener("abort", current.onAbort, { once: true });
      turn.onProgress?.({ type: "started" });
      const message = { type: "user", message: { role: "user", content } };
      child.stdin?.write(`${JSON.stringify(message)}\n`);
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
