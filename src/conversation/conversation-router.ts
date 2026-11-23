import { basename } from "node:path";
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
  saysWrongChat,
  withoutLeadIn,
} from "../voice/phrases.js";
import { callsVarys } from "./attention.js";

// Where a request goes, once the user has said it: to Varys itself (devices, stopping), to one of
// the user's open agent sessions through the switchboard, to a new task in a project folder, or to
// the conversation's own task in the general folder. It also writes the short notes on sessions and
// projects that the conversation's agent is given as background.

/**
 * Claude's work on one request: streams its answer to `onText` and resolves with all of it.
 * `onTool` is told each tool it uses, with a short note of the input.
 */
export type TaskRun = (
  onText: (text: string) => void,
  signal: AbortSignal,
  onTool?: (name: string, input?: string) => void,
) => Promise<string>;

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
   * Adds the user's words to the task that is running in `folder`, or in the general chat
   * without one, so they join its answer. False when none is running there or it can't take
   * them.
   */
  steer?: (words: string, folder?: string) => boolean;
  /** "Use the phone camera": what was done, or undefined when the words are something else. */
  use: (words: string) => Promise<string | undefined>;
  switchboard: Pick<Switchboard, "route">;
  /** Project folders a task can start in: those of the user's sessions and the place's own. */
  folders: () => string[];
  task: StartTask;
  /** Runs a `user_said` routine whose phrase was said on the device. True if one was. */
  routine?: (words: string, deviceId: string | undefined) => boolean;
  /** The user's projects the words name, by name or by a word they call it. */
  projects?: (words: string) => { name: string; folder: string }[];
  /**
   * Puts words about the project in `folder` into a chat there the user can see: the one its
   * last request went to or one they have open, unless `fresh`, else a new one. Resolves with
   * the line Varys says about it, or undefined when it runs as Varys's own task there instead.
   */
  toProject?: (
    folder: string,
    words: string,
    options: { fresh: boolean; title: string },
  ) => Promise<string | undefined>;
  /**
   * The project whose chat answered the user last, when that was said, and whether it ended on
   * a question for them.
   */
  answered?: () => { folder: string; at: number; question: boolean } | undefined;
  /**
   * The words just put into the project chat in `folder` were meant for the general chat: tells
   * that chat not to act on them.
   */
  withdraw?: (folder: string) => void;
  log?: (line: string) => void;
  now?: () => number;
}

export interface RouteState {
  working: boolean;
  /** Where it was said. */
  deviceId?: string;
}

/** How long the last project is kept in mind for the general chat. */
const recentMs = 30 * 60_000;

/** The user wants the general chat again, not the project they were just in. */
const toGeneral =
  /\b(?:back to (?:varys|general|the general (?:chat|one))|(?:the |my )?general (?:chat|one|session)|(?:the )?varys chat|main chat)\b/i;

/** Decides where each thing the user says goes, without a model call. */
export interface Router {
  /** `working` is true while Claude works on something the user asked in this conversation. */
  route(words: string, state: RouteState): Promise<Routed>;
  /** The conversation closed: the next one starts with the conversation's own task again. */
  conversationEnded(): void;
  /** Follow-ups go to the project in `folder` for a while, e.g. after Claude handed it on. */
  follow(folder: string, words?: string): void;
  /**
   * The project the user last had Varys work in, and what they asked there, for a while after:
   * the general chat is told, so it can hand on a request that carries that work on even when
   * it names nothing.
   */
  recentProject(): RecentProject | undefined;
}

export interface RecentProject {
  folder: string;
  words: string;
  at: number;
}

const startIn =
  /^(?:start|begin|open|create|make)\s+(?:a\s+)?(?:new\s+)?(?:task|session|chat|job)\s+(?:in|for|on|at)\s+(.+)$/i;
const maxNameWords = 4;
/** What the user says next goes to the project they were just talking about, this long. */
const followMs = 10 * 60_000;
/**
 * What the user says this soon after a chat asked them something is their answer, and goes back
 * to that chat, unless it names another project or goes back to the general chat.
 */
const replyMs = 90_000;
/** How long after words went to a project's chat "no, that was for you" takes them back. */
const wrongChatMs = 2 * 60_000;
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

function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0 && word !== "the");
}

/** Whether a folder is the project the user named, e.g. "the game" for ~/code/my-game. */
export function folderMatches(name: string, folder: string): boolean {
  const said = wordsOf(name);
  if (said.length === 0) return false;
  const own = wordsOf(basename(folder));
  return said.join("") === own.join("") || said.every((word) => own.includes(word));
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

/** The folder picked from `folders` by its place in the list or by words of its path. */
function pickFolder(request: string, folders: readonly string[]): string | undefined {
  const text = request.toLowerCase();
  const ordinals: [RegExp, number][] = [
    [/\b(first|1st|number one)\b/, 0],
    [/\b(second|2nd|number two)\b/, 1],
    [/\b(third|3rd|number three)\b/, 2],
  ];
  for (const [pattern, index] of ordinals) {
    if (pattern.test(text) && index < folders.length) return folders[index];
  }
  if (/\b(last|other)\b/.test(text)) return folders.at(-1);
  const said = new Set(wordsOf(request));
  const scores = folders.map((folder) => wordsOf(folder).filter((word) => said.has(word)).length);
  const best = Math.max(...scores);
  if (best === 0 || scores.filter((score) => score === best).length > 1) return undefined;
  return folders[scores.indexOf(best)];
}

/** "/Users/a/code/my-game" → "my-game in code", to tell same-named folders apart. */
function describeFolder(folder: string): string {
  const parent = basename(folder.slice(0, folder.length - basename(folder).length - 1));
  return parent === "" ? basename(folder) : `${basename(folder)} in ${parent}`;
}

/** The user means a chat they already have, not a new task. */
const sameChat =
  /\b(?:same|that|this|my|the|existing|running|open|current) (?:chat|thread|conversation|session|agent)\b/i;

/**
 * Words that only carry on the request before: "and…", "also…", "make it shorter". They carry
 * on a project's request only while the user's words went there last.
 */
const followUp = new RegExp(
  String.raw`${leading([...leadIns, ...nameSpellings])}(?:(?:and|also|plus|then|but|actually)\b|(?:make|change|send|push|fix|add|remove|undo|shorten|keep|try) (?:it|that|this|them)\b)`,
  "i",
);

/**
 * The live voice hands on what the user said, and this decides where it goes: Varys's own
 * business (devices, stopping), an open session through the switchboard, a new task in a
 * project folder, or else the conversation's own task, where follow-ups keep their context.
 * Open sessions get the user's words only; a new task gets them with the profile.
 */
export function createRouter(parts: RouterParts): Router {
  const now = parts.now ?? Date.now;
  /** A project task started in this conversation: what the user says next goes there too. */
  let current: string | undefined;
  /** When the user last spoke about the current project. */
  let currentAt = 0;
  /** The last project request, for the general chat to know about. */
  let recent: RecentProject | undefined;
  const remember = (folder: string, words: string) => {
    recent = { folder, words, at: now() };
  };
  /**
   * Words waiting for the user to say which of several folders they meant. `named`: the folders
   * are projects the words named, and the answer sends them on as words naming that one would.
   */
  let choice: { words: string; folders: string[]; named: boolean; at: number } | undefined;
  /** The project folders a task was asked for without saying what: the answer is the task. */
  let taskFor: { folders: string[]; at: number } | undefined;
  /** When the user's words last reached the router. */
  let heardAt = Number.NEGATIVE_INFINITY;
  /** When the general chat's last answer came in, and whether it asked the user something. */
  let general: { at: number; asked: boolean } | undefined;
  /** Counts the general chat's runs, so only the latest one's answer is kept. */
  let generalRuns = 0;
  /** The words the user's last turn put into a project's chat, for "no, that was for you". */
  let away: { words: string; folder: string; at: number } | undefined;
  /** The general chat asked something, and the user has said nothing since. */
  const generalAsked = () =>
    general?.asked === true && general.at >= heardAt && now() - general.at <= replyMs;

  /** The general chat's run, noting whether its answer ends on a question for the user. */
  const inGeneral =
    (run: TaskRun): TaskRun =>
    async (onText, signal, onTool) => {
      generalRuns += 1;
      const mine = generalRuns;
      const answer = await run(onText, signal, onTool);
      if (mine === generalRuns && !signal.aborted) {
        general = { at: now(), asked: /\?["')\]]*\s*$/.test(answer) };
      }
      return answer;
    };

  /**
   * The words go into a chat in the project the user can see; where the agent has none, they
   * run as Varys's own task there.
   */
  const toChat = async (
    words: string,
    folder: string,
    options: { fresh: boolean; title: string },
  ): Promise<Routed | undefined> => {
    const line = await parts.toProject?.(folder, words, options);
    if (line === undefined) return undefined;
    away = { words, folder, at: now() };
    return { say: line };
  };

  /**
   * Words said while the task in `folder` runs join it; without a folder, the general chat's.
   * A task running in another folder doesn't take them: they are not about its work.
   */
  const steerIn = (folder?: string): { steer?: (words: string) => boolean } => {
    const steer = parts.steer;
    return steer === undefined ? {} : { steer: (words) => steer(words, folder) };
  };

  /** The general chat takes the user's words, joining its run when one is going. */
  const toGeneralChat = (words: string): Routed => ({
    answer: inGeneral(parts.task(words, { fresh: false, title: taskName(withoutLeadIn(words)) })),
    ...steerIn(),
  });

  const startTask = async (words: string, folder: string): Promise<Routed> => {
    current = folder;
    currentAt = now();
    remember(folder, words);
    parts.log?.(`starting a task in ${folder}`);
    const title = taskName(words);
    return (
      (await toChat(words, folder, { fresh: true, title })) ?? {
        answer: parts.task(words, { folder, fresh: true, title }),
      }
    );
  };

  /**
   * A request about a project goes to its folder: into the chat its last request went to or one
   * the user has open there. Run as Varys's own task, a follow-up continues the session the user
   * was just talking to there, anything else starts a new one.
   */
  const inProject = async (said: string, words: string, folder: string): Promise<Routed> => {
    const followUp = current === folder && now() - currentAt <= followMs;
    current = folder;
    currentAt = now();
    remember(folder, said);
    const title = taskName(words);
    const chat = await toChat(said, folder, { fresh: false, title });
    if (chat !== undefined) return chat;
    parts.log?.(`${followUp ? "continuing" : "starting"} a task in ${folder}`);
    return { answer: parts.task(said, { folder, fresh: !followUp, title }) };
  };

  /**
   * How many of the first `words` name the project, and its folders: the most that name the
   * folder of a recent session or of the place, else the fewest that name a project in
   * projects.md. Those match a name or word anywhere in the text, so more would take in the task.
   */
  const projectName = (
    words: readonly string[],
  ): { count: number; found: string[] } | undefined => {
    const most = Math.min(maxNameWords, words.length);
    const nameOf = (count: number) =>
      words
        .slice(0, count)
        .join(" ")
        .replace(/[,:;]$/, "");
    for (let count = most; count >= 1; count -= 1) {
      const found = parts.folders().filter((folder) => folderMatches(nameOf(count), folder));
      if (found.length > 0) return { count, found };
    }
    for (let count = 1; count <= most; count += 1) {
      const found = (parts.projects?.(nameOf(count)) ?? []).map((project) => project.folder);
      if (found.length > 0) return { count, found };
    }
    return undefined;
  };

  /** "the game add a pause menu" → the game folder and "add a pause menu". */
  const inFolder = (rest: string): Promise<Routed> | Routed => {
    const words = rest.split(/\s+/);
    const named = projectName(words);
    if (named === undefined) {
      const name = rest.split(/[,:;]/)[0]?.split(/\s+/).slice(0, 2).join(" ") ?? rest;
      return { say: `I don't know a project called ${name.replace(/^the\s+/i, "")}.` };
    }
    const { count, found } = named;
    const task = words
      .slice(count)
      .join(" ")
      .replace(/^[,:;-]\s*/, "")
      .replace(/^(?:to|and)(?:\s+|$)/i, "")
      .trim();
    if (task === "") {
      taskFor = { folders: found, at: now() };
      return { say: "What should the task be?" };
    }
    // Never guess between folders: the user says which.
    return taskIn(task, found);
  };

  /** Starts the task in the one folder, or asks which one when there are several. */
  const taskIn = (task: string, found: readonly string[]): Promise<Routed> | Routed => {
    if (found.length > 1) {
      choice = { words: task, folders: [...found], named: false, at: now() };
      return {
        say: `There are ${found.length}: ${found.map(describeFolder).join(", or ")}. Which one?`,
      };
    }
    return startTask(task, found[0] as string);
  };

  return {
    async route(said, state) {
      // The general chat's question is answered now, if anything: the user said something.
      const asked = generalAsked();
      heardAt = now();
      // "Varys?", or "Very." on its own, the name misheard: the user is getting its attention.
      if (callsVarys(said)) return { say: "Yes?" };
      const words = withoutLeadIn(said);
      if (words === "") return { say: "" };

      // "No, that was for you": the words just put into a project's chat go to the general chat
      // instead, and that chat is told to leave them.
      const sent = away;
      away = undefined;
      if (sent !== undefined && now() - sent.at <= wrongChatMs && saysWrongChat(said)) {
        current = undefined;
        recent = undefined;
        parts.withdraw?.(sent.folder);
        parts.log?.(`the user's last words were for the general chat, not ${sent.folder}`);
        return toGeneralChat(sent.words);
      }

      const open = choice;
      choice = undefined;
      if (open !== undefined && now() - open.at <= 2 * 60_000) {
        // Varys asked by the projects' names, so the answer may be a name or a word for one.
        const byName = open.named
          ? (parts.projects?.(words) ?? []).filter((project) =>
              open.folders.includes(project.folder),
            )
          : [];
        const folder = byName.length === 1 ? byName[0]?.folder : pickFolder(words, open.folders);
        // A request naming projects goes on as one naming the picked project would: into the
        // chat open there. "Start a task in the game" starts a new one.
        if (folder !== undefined && open.named) {
          return inProject(open.words, withoutLeadIn(open.words), folder);
        }
        if (folder !== undefined) return startTask(open.words, folder);
        parts.log?.("the user didn't pick one of the folders; dropped the task");
      }

      // "Start a task in the game." "What should the task be?" "Add a pause menu."
      const pending = taskFor;
      taskFor = undefined;
      if (pending !== undefined && now() - pending.at <= 2 * 60_000 && !saysStop(words)) {
        return taskIn(words, pending.folders);
      }

      // Only "stop" is Varys's to answer itself: anything else, the time or what's running
      // included, Claude answers.
      if (state.working && saysStop(words)) return { stop: true };
      const used = await parts.use(words);
      if (used !== undefined) return { say: used };

      const routed = await parts.switchboard.route(said.trim());
      if (routed !== undefined) {
        // "Back to Varys" ends a project task's turn too.
        if (/\bback to varys\b/i.test(words)) current = undefined;
        return { say: routed };
      }

      const started = startIn.exec(words);
      if (started !== null) return inFolder(started[1] ?? "");

      if (parts.routine?.(words, state.deviceId) === true) return { say: "" };

      // "Send it to my chat in the website": Claude works out which chat, with the handoff tool.
      const named = sameChat.test(words) ? [] : (parts.projects?.(words) ?? []);
      if (named.length > 1) {
        // Never guess between projects: the user says which.
        choice = {
          words: said.trim(),
          folders: named.map((project) => project.folder),
          named: true,
          at: now(),
        };
        const names = named.map((project) => project.name);
        return { say: `Your ${names.slice(0, -1).join(", ")} or ${names.at(-1)}?` };
      }
      if (named[0] !== undefined) return inProject(said.trim(), words, named[0].folder);

      // "And make it shorter" right after a project request goes on there. Anything else that
      // names no project goes to the conversation's own task, in the general folder: it knows
      // the projects, and hands a request on to one when that is meant.
      // "Back to the general chat": the project is left, here and for the general chat.
      const back = toGeneral.test(words);
      if (back) {
        current = undefined;
        recent = undefined;
      }
      // The user answers the question a project's chat just asked them: it goes back there.
      // Only when nothing the general chat said came after it, which the user answers instead.
      const answered = back ? undefined : parts.answered?.();
      if (
        answered?.question === true &&
        now() - answered.at <= replyMs &&
        (general === undefined || answered.at > general.at)
      ) {
        current = answered.folder;
        currentAt = now();
        remember(answered.folder, said.trim());
        const chat = await toChat(said.trim(), answered.folder, {
          fresh: false,
          title: taskName(words),
        });
        if (chat !== undefined) return chat;
      }
      // The user answers what the general chat just asked them: "send it to Contact One" is for it,
      // not for the project they talked about before.
      const following =
        !asked &&
        current !== undefined &&
        now() - currentAt <= followMs &&
        followUp.test(said.trim());
      if (following && current !== undefined) {
        currentAt = now();
        remember(current, said.trim());
        const chat = await toChat(said.trim(), current, { fresh: false, title: taskName(words) });
        if (chat !== undefined) return chat;
        // Claude gets the user's words as they said them, in Varys's own chat there.
        return {
          answer: parts.task(said.trim(), {
            folder: current,
            fresh: false,
            title: taskName(words),
          }),
          ...steerIn(current),
        };
      }
      // The general chat: the user talks about something else now, so "send it" no longer
      // carries on the project they talked about before. Its last request stays in mind for the
      // general chat, which can hand words on there.
      current = undefined;
      return toGeneralChat(said.trim());
    },

    conversationEnded() {
      current = undefined;
      choice = undefined;
      taskFor = undefined;
      general = undefined;
    },

    follow(folder, words) {
      current = folder;
      currentAt = now();
      if (words !== undefined) remember(folder, words);
    },

    recentProject() {
      if (recent === undefined || now() - recent.at > recentMs) return undefined;
      return { ...recent };
    },
  };
}
