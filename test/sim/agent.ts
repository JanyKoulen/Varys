import type { Agent, AgentReply, AgentSession } from "../../src/core/providers.js";
import { rememberPrompt } from "../../src/routines/runner.js";

export interface AgentTask {
  /** A routine run, or a request handed over from the voice conversation. */
  kind: "routine" | "voice";
  prompt: string;
  /** For voice tasks, what the user said, as Varys handed it on. */
  request: string;
  /** A project folder the task was started in; undefined is Varys's own folder. */
  folder?: string;
  startedAt: number;
  endedAt?: number;
  /** A started agent kept running (a session), or a fresh process for this task alone. */
  via: "session" | "run";
  /** True when Varys called the task off before it finished. */
  cancelled: boolean;
  /** Words the user added while the agent worked on it, as Varys passed them on. */
  added: string[];
  reply?: AgentReply;
}

export interface AgentWork {
  /** Spends time on the task, on the scene's clock. */
  work(ms: number): Promise<void>;
  /** Writes the next piece of the answer, as Claude streams it while it is still writing. */
  write(text: string): void;
  signal: AbortSignal | undefined;
}

/** How the fake agent handles one task. */
export type AgentScript = (task: AgentTask, work: AgentWork) => AgentReply | Promise<AgentReply>;

const voiceRequest = /The user said to Varys, out loud: "([^\n]*)"\n/;
const addedWords = /the user added, out loud: "([^\n]*)"/;

/**
 * A coding agent that follows the scene's script instead of running Claude Code. It keeps one
 * warm session for voice requests, taking turns one at a time like the real one, and records
 * every task it was given and whether it came to a started session or a fresh run.
 */
export function createSimAgent(script: AgentScript, name = "claude-code") {
  const tasks: AgentTask[] = [];
  /** The quiet last turns of conversations, which ask the agent to update the profile. */
  const remembered: string[] = [];
  /** The task a session is working on, which takes words added meanwhile. */
  let running: AgentTask | undefined;

  const perform = async (
    prompt: string,
    via: AgentTask["via"],
    signal?: AbortSignal,
    onText?: (text: string) => void,
    folder?: string,
  ): Promise<AgentReply> => {
    if (prompt === rememberPrompt) {
      remembered.push(prompt);
      return { ok: false, spoken: "" };
    }
    const request = voiceRequest.exec(prompt)?.[1] ?? "";
    const task: AgentTask = {
      kind: request === "" ? "routine" : "voice",
      prompt,
      request,
      via,
      ...(folder === undefined ? {} : { folder }),
      startedAt: Date.now(),
      cancelled: false,
      added: [],
    };
    tasks.push(task);
    running = task;
    const work = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const write = (text: string) => {
      if (signal?.aborted !== true) onText?.(text);
    };
    const reply = await script(task, { work, write, signal });
    if (running === task) running = undefined;
    task.endedAt = Date.now();
    task.cancelled = signal?.aborted === true;
    task.reply = task.cancelled ? { ok: false, spoken: "", error: "cancelled" } : reply;
    return task.reply;
  };

  /** The agent running in `folder`, e.g. a project a task was started in. */
  const inFolder = (folder?: string): Agent => ({
    name,
    available: async () => ({ ok: true }),
    run: (request, signal) => perform(request.prompt, "run", signal, request.onText, folder),
    openSession(): AgentSession {
      // Like Claude Code's, the session's replies name it, so a follow-up continues it.
      const id = `sim-${folder ?? "varys"}`;
      let turns = Promise.resolve();
      const session: AgentSession = {
        alive: true,
        send(turn, signal) {
          const reply = turns.then(async () => ({
            sessionId: id,
            ...(await perform(turn.prompt, "session", signal, turn.onText, folder)),
          }));
          turns = reply.then(
            () => {},
            () => {},
          );
          return reply;
        },
        steer(prompt) {
          if (running === undefined || running.via !== "session") return false;
          running.added.push(addedWords.exec(prompt)?.[1] ?? prompt);
          return true;
        },
        async close() {
          (session as { alive: boolean }).alive = false;
        },
      };
      return session;
    },
  });
  return { agent: inFolder(), inFolder, tasks, remembered };
}
