import type { AgentStatus } from "../chats/agent-registry.js";
import type { Switchboard } from "../chats/switchboard.js";
import { statusLine } from "../chats/switchboard-words.js";
import type { ShelfEntry } from "../memory/shelf.js";
import {
  leadIns,
  leading,
  nameSpellings,
  politeAsks,
  saysStop,
  withoutLeadIn,
} from "../voice/phrases.js";
import { callsVarys } from "./attention.js";

// Where the user's words go once they have said them. Varys itself answers only what can't wait
// for a model: "stop", calling its name, a device to switch to, a routine's own phrase, and
// words for the one session the user is talking with directly. Everything else goes to the
// conversation's own chat, where Claude decides: it answers, hands the words to a project, or
// passes them to one of the user's sessions. This file also writes the short notes on sessions
// that Claude is given as background.

/**
 * Claude's work on one request: streams its answer to `onText` and resolves with all of it.
 * `onTool` is told each tool it uses, with a short note of the input.
 */
export type TaskRun = (onText: (text: string) => void, signal: AbortSignal) => Promise<string>;

/** Where the user's words went. */
export type Routed =
  /** Varys's own reply, said word for word; "" says nothing. */
  | { say: string }
  /**
   * Claude answers out loud itself, in Varys's voice, as it writes. `steer`: the words go to
   * the task already running, if there is one, rather than starting another; true for words
   * that name no project, which the conversation's own task would get anyway.
   */
  | { answer: TaskRun; steer?: (words: string) => boolean }
  /** The user wants the task in progress stopped. */
  | { stop: true };

/** Starts Claude on the user's words, for a shelf entry called `title`. */
export type StartTask = (
  words: string,
  options: {
    /** A project folder; undefined is the conversation's own task in Varys's folder. */
    folder?: string;
    /** A new session, rather than the one follow-ups share. */
    fresh: boolean;
    title: string;
    /** Continues this Claude Code session, e.g. the user's own chat in the project. */
    resume?: string;
  },
) => TaskRun;

export interface RouterParts {
  /**
   * Adds the user's words to the conversation's own task while it runs, so they join its
   * answer. False when none is running or it can't take them.
   */
  steer?: (words: string) => boolean;
  /** "Use the phone camera": what was done, or undefined when the words are something else. */
  use: (words: string) => Promise<string | undefined>;
  /** Words for the session the user talks with directly, if they do. */
  switchboard: Pick<Switchboard, "direct">;
  task: StartTask;
  /** Runs a `user_said` routine whose phrase was said on the device. True if one was. */
  routine?: (words: string, deviceId: string | undefined) => boolean;
}

export interface RouteState {
  working: boolean;
  /** Where it was said. */
  deviceId?: string;
}

/** Decides where each thing the user says goes, without a model call. */
export interface Router {
  /** `working` is true while Claude works on something the user asked in this conversation. */
  route(words: string, state: RouteState): Promise<Routed>;
}

/** What Varys says when the user stops Claude's task. */
export const stoppedReply = "Okay, I stopped.";
const statusWindowMs = 5 * 3_600_000;
const maxStatusLines = 6;

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

const askLead = new RegExp(
  leading([
    ...leadIns,
    ...politeAsks,
    ...nameSpellings,
    "i want you to",
    "i need you to",
    "i'd like you to",
    "go and",
    "go",
  ]),
  "i",
);
const askTail = /[\s,]*(?:for me|please|now|right now|thanks|thank you)?[\s.!?…]*$/i;
const maxTaskWords = 7;
/** Small words a short name shouldn't end on. */
const dangling = /^(?:a|an|the|to|of|in|on|at|for|and|or|with|my|your|about|from|that|this|is)$/i;

/**
 * A short name for a task, from the user's request: "Okay, can you write an email to my sister
 * about Sunday please" → "write an email to my sister". Shown in the view, not said.
 */
export function taskName(request: string): string {
  const core = request.trim().replace(askLead, "").replace(askTail, "").trim();
  const words = core.split(/\s+/).filter((word) => word !== "");
  if (words.length === 0) return request.trim();
  const kept = words.slice(0, maxTaskWords);
  while (kept.length > 1 && dangling.test((kept.at(-1) ?? "").replace(/[,.;:!?]+$/, "")))
    kept.pop();
  return kept.join(" ").replace(/[,.;:!?…]+$/, "");
}

/** "40 seconds", "2 minutes", for how long something has run. */
function spokenDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/** How much a session's state is news for the user: lower comes first. */
function newsRank(agent: AgentStatus): number {
  switch (agent.state) {
    case "approval":
      return 0;
    case "working":
      return 1;
    case "waiting":
      return 2;
    default:
      return 3;
  }
}

/**
 * The user's open sessions, one sentence each, for Claude: the ones asking for approval, working
 * or waiting with an answer first, then the rest by when they were last active. Chats that are
 * only open, with nothing to tell them apart ("your Varys chat is open"), are counted instead of
 * listed: a dozen of those lines would say nothing and push out the ones that matter.
 */
function chatLines(sessions: readonly AgentStatus[]): { lines: string[]; quiet: number } {
  const ordered = sessions
    .filter((agent) => agent.state !== "ended")
    .sort((a, b) => newsRank(a) - newsRank(b) || b.lastActive - a.lastActive);
  const lines: string[] = [];
  let quiet = 0;
  for (const agent of ordered) {
    const line = statusLine(agent, { titled: true, topic: true });
    const nothing =
      newsRank(agent) === 3 &&
      agent.note === undefined &&
      agent.title === undefined &&
      agent.topic === undefined &&
      agent.ownName === undefined;
    if (lines.includes(line) || (nothing && /^your\b/i.test(agent.name.trim()))) {
      quiet += 1;
      continue;
    }
    lines.push(line);
  }
  return { lines, quiet };
}

/** "3 other chats are open with nothing going on.", for chats `chatLines` only counted. */
function quietNote(quiet: number, alone: boolean): string {
  if (quiet === 0) return "";
  const other = alone ? "" : " other";
  return quiet === 1
    ? `One${other} chat is open with nothing going on.`
    : `${quiet}${other} chats are open with nothing going on.`;
}

/** At most `maxStatusLines` lines, then how many more there are and the quiet chats. */
function capped(lines: readonly string[], quiet: number): string {
  const shown = lines.slice(0, maxStatusLines);
  const more = lines.length - shown.length;
  return [
    ...shown,
    ...(more > 0 ? [`And ${more} more.`] : []),
    quietNote(quiet, lines.length === 0),
  ]
    .filter((line) => line !== "")
    .join(" ");
}

/** The user's open sessions, one sentence each: "game is working: fix the jump." */
export function sessionsNote(sessions: readonly AgentStatus[]): string {
  const { lines, quiet } = chatLines(sessions);
  return capped(lines, quiet);
}

/**
 * "Game is working: fix the jump. The task "email Sam" is done.": what Varys knows of the last
 * five hours, for Claude's background.
 */
export function statusReport(
  sessions: readonly AgentStatus[],
  shelf: readonly ShelfEntry[],
  now: number,
): string {
  const { lines, quiet } = chatLines(sessions);
  const recent = shelf.filter((entry) => now - entry.at <= statusWindowMs).reverse();
  for (const entry of recent) {
    if (entry.kind === "task") {
      if (entry.state === "working") {
        // How long it has run and what it is doing, from the task itself.
        const doing = entry.note === undefined ? "" : `, ${entry.note}`;
        lines.push(
          sentence(
            `The task "${entry.title}" is working, ${spokenDuration(now - entry.since)} in${doing}`,
          ),
        );
        continue;
      }
      lines.push(sentence(`The task "${entry.title}" is ${entry.state ?? "done"}`));
    } else if (entry.kind === "session" && entry.state === "ended") {
      lines.push(sentence(`${entry.title} ended earlier`));
    }
  }
  if (lines.length === 0 && quiet === 0) {
    return "Nothing is running, and nothing happened in the last five hours.";
  }
  return capped(lines, quiet);
}

/**
 * The live voice hands on what the user said, and this decides where it goes: Varys's own
 * business, the session the user talks with directly, or the conversation's own chat, where
 * Claude answers or passes the words on.
 */
export function createRouter(parts: RouterParts): Router {
  return {
    async route(said, state) {
      // "Varys?", or "Very." on its own, the name misheard: the user is getting its attention.
      if (callsVarys(said)) return { say: "Yes?" };
      const words = withoutLeadIn(said);
      if (words === "") return { say: "" };
      if (state.working && saysStop(words)) return { stop: true };
      // "Talk to me through the Mini": at once, without a run of Claude.
      const used = await parts.use(words);
      if (used !== undefined) return { say: used };
      const direct = await parts.switchboard.direct(said.trim());
      if (direct !== undefined) return { say: direct };
      if (parts.routine?.(words, state.deviceId) === true) return { say: "" };
      return {
        answer: parts.task(said.trim(), { fresh: false, title: taskName(words) }),
        ...(parts.steer === undefined ? {} : { steer: parts.steer }),
      };
    },
  };
}
