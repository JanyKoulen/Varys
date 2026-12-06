import { rememberPrompt } from "../../src/agents/voice-delegate.js";
import type { Agent, AgentReply, AgentSession } from "../../src/core/providers.js";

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
  /**
   * Watches the user through Varys for `ms`, as its `watch` tool does, unless the user says
   * they are done first: resolves why it ended early, if it did.
   */
  watch(ms: number): Promise<string | undefined>;
  signal: AbortSignal | undefined;
  /** Varys's own tools, as Claude calls them through MCP. */
  varys: SimVarysTools;
}

/** The tools Varys's own runs call to pass the user's words on. */
export interface SimVarysTools {
  tell(text: string, to: string, talk?: boolean): Promise<string>;
  handOff(project: string, request: string, sameChat?: boolean): Promise<string>;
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
export function createSimAgent(
  script: AgentScript,
  varys: () => SimVarysTools,
  name = "claude-code",
) {
  const tasks: AgentTask[] = [];
  /** The quiet last turns of conversations, which ask the agent to update the profile. */
  const remembered: string[] = [];
  /** The task each folder's session is working on, which takes words added meanwhile. */
  const running = new Map<string | undefined, AgentTask>();
  /** What the agent is watching through Varys, each ended early with why. */
  const watches = new Set<(reason: string) => void>();
  /** What the user said while being watched, kept with the watch as Varys's watch does. */
  const noted: string[] = [];
  const watching = {
    active: () => watches.size > 0,
    end(reason: string): number {
      const count = watches.size;
      for (const end of [...watches]) end(reason);
      return count;
    },
    note(words: string): number {
      if (watches.size > 0) noted.push(words);
      return watches.size;
    },
  };
  const watch = (ms: number) =>
    new Promise<string | undefined>((resolve) => {
      const end = (reason?: string) => {
        clearTimeout(timer);
        watches.delete(end);
        resolve(reason);
      };
      const timer = setTimeout(() => end(), ms);
      watches.add(end);
    });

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
    if (via === "session") running.set(folder, task);
    // Called off the moment Varys stops it, though the script runs on to its end.
    signal?.addEventListener(
      "abort",
      () => {
        if (task.endedAt === undefined) task.cancelled = true;
      },
      { once: true },
    );
    const work = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const write = (text: string) => {
      if (signal?.aborted !== true) onText?.(text);
    };
    const reply = await script(task, { work, write, watch, signal, varys: varys() });
    if (running.get(folder) === task) running.delete(folder);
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
      // Closing the session ends its process, and with it the turn it was working on.
      const ended = new AbortController();
      const session: AgentSession = {
        alive: true,
        send(turn, signal) {
          const stops =
            signal === undefined ? ended.signal : AbortSignal.any([signal, ended.signal]);
          const reply = turns.then(async () => ({
            sessionId: id,
            ...(await perform(turn.prompt, "session", stops, turn.onText, folder)),
          }));
          // Like Claude Code's interrupt, calling a turn off lets the next one begin.
          turns = new Promise<void>((resolve) => {
            reply.then(
              () => resolve(),
              () => resolve(),
            );
            stops.addEventListener("abort", () => resolve(), { once: true });
          });
          return reply;
        },
        steer(prompt) {
          const task = running.get(folder);
          // A turn called off takes no more words: they need a turn of their own.
          if (task === undefined || task.cancelled || !session.alive) return false;
          task.added.push(addedWords.exec(prompt)?.[1] ?? prompt);
          return true;
        },
        async close() {
          (session as { alive: boolean }).alive = false;
          ended.abort();
        },
      };
      return session;
    },
  });
  return { agent: inFolder(), inFolder, tasks, remembered, watching, noted };
}
