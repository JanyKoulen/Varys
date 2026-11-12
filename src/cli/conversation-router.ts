import { basename } from "node:path";
import { type ShelfEntry, taskIdPrefix } from "../routines/shelf.js";
import { type AgentStatus, plainFolder } from "./agent-registry.js";
import { hasNews, type Switchboard, spokenName, statusLine } from "./switchboard.js";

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
   * Adds the user's words to the task that is running, so they join its answer. False when
   * none is running or it can't take them.
   */
  steer?: (words: string) => boolean;
  /** "Use the phone camera": what was done, or undefined when the words are something else. */
  use: (words: string) => Promise<string | undefined>;
  switchboard: Pick<Switchboard, "route">;
  /** The user's sessions open now, for "what's running?". */
  sessions: () => AgentStatus[];
  /** This place's shelf: tasks Varys started, sessions and what the user asked today. */
  shelf: () => ShelfEntry[];
  /** Project folders a task can start in: those of the user's sessions and the place's own. */
  folders: () => string[];
  /** The general folder, where requests that name no project run: a status doesn't name it. */
  home?: string;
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

const lead = /^(?:(?:and|so|okay|ok|hey|please|can you|could you|would you|varys)[\s,.!?…-]+)*/i;
/** "Stop", "cancel that", "never mind": the user wants Claude's task stopped. */
export const stopTask =
  /^(?:(?:no|okay|ok|actually|wait|please)[\s,.!?…-]+)*(?:stop|cancel|never ?mind|forget it|stop it|stop that|cancel (?:it|that|the task))[\s.!]*(?:please)?[\s.!]*$/i;
/**
 * A clear status question, as all the user said: "what's running?", "are you done yet?". Small
 * talk such as "how's it going" goes to Claude, which knows what is running too.
 */
const whatsRunning =
  /^(?:what'?s running|what is running|(?:is )?anything running|what are you (?:doing|working on)|how far (?:are you|along(?: are you)?)|are you (?:done|finished) yet|is it (?:done|finished) yet|(?:what|which) (?:\w+ )?(?:sessions|agents|chats|tasks) (?:do i have |have i got |are |i have )?(?:open|running))(?:[\s,]+(?:now|right now|varys))*[\s.!?…]*$/i;
/** "What time is it?": answered from the clock, without Claude. Not "what time is it in Tokyo". */
const asksTime =
  /^(?:(?:um|uh|oh|hey|hi|sorry|tell me|do you know|varys)[\s,.!?…-]+)*(?:what'?s the time|what is the time|what time is it|what time'?s it|(?:do you )?(?:know|have) the time|tell me the time)(?:[\s,]+(?:now|right now|please|varys))*[\s.!?…]*$/i;
/** "What's the date?", "What day is it today?": answered from the calendar, without Claude. */
const asksDate =
  /^(?:(?:um|uh|oh|hey|hi|sorry|tell me|do you know|varys)[\s,.!?…-]+)*(?:what'?s (?:the date|today'?s date)|what is (?:the date|today'?s date|today)|what'?s today|what day is (?:it|today)|what day of the week is (?:it|today)|what'?s the day today|which day is (?:it|today))(?:[\s,]+(?:today|now|please|varys))*[\s.!?…]*$/i;

/**
 * Varys's own answer to "what time is it?" or "what's the date?", from the computer's clock:
 * a second or two, where Claude takes ten or more. Undefined for anything else.
 */
export function clockAnswer(words: string, at: Date, timeZone?: string): string | undefined {
  const zone = timeZone === undefined ? {} : { timeZone };
  if (asksTime.test(words)) {
    const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", ...zone });
    return `It's ${time.format(at)}.`;
  }
  if (asksDate.test(words)) {
    const date = new Intl.DateTimeFormat("en-US", {
      weekday: "long",
      month: "long",
      day: "numeric",
      ...zone,
    });
    return `It's ${date.format(at)}.`;
  }
  return undefined;
}
const startIn =
  /^(?:start|begin|open|create|make)\s+(?:a\s+)?(?:new\s+)?(?:task|session|chat|job)\s+(?:in|for|on|at)\s+(.+)$/i;
const maxNameWords = 4;
/** What the user says next goes to the project they were just talking about, this long. */
const followMs = 10 * 60_000;
/**
 * What the user says this soon after a project's chat asked them something is their answer, and
 * goes back to that chat, unless it names another project or goes back to the general chat.
 */
const replyMs = 90_000;
/** What Varys says when the user stops Claude's task. */
export const stoppedReply = "Okay, I stopped.";
const statusWindowMs = 5 * 3_600_000;
const maxStatusLines = 6;
/** A spoken status names this many things at most, and counts the rest. */
const maxSpokenLines = 3;

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

const askLead =
  /^(?:(?:and|so|okay|ok|hey|please|um|uh|varys|can you|could you|would you|will you|i want you to|i need you to|i'd like you to|go and|go)[\s,.!?…-]+)*/i;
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
export function spokenDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/** The user's open sessions, one sentence each: "game is working: fix the jump." */
export function sessionsNote(sessions: readonly AgentStatus[]): string {
  return sessions
    .filter((agent) => agent.state !== "ended")
    .slice(0, maxStatusLines)
    .map(statusLine)
    .join(" ");
}

/**
 * "Game is working: fix the jump. The task "email Sam" is done.": what Varys knows of the last
 * five hours, for Claude's background. The user hears `spokenStatus` instead.
 */
export function statusReport(
  sessions: readonly AgentStatus[],
  shelf: readonly ShelfEntry[],
  now: number,
): string {
  const lines = sessions.filter((agent) => agent.state !== "ended").map(statusLine);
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
  if (lines.length === 0) return "Nothing is running, and nothing happened in the last five hours.";
  const shown = lines.slice(0, maxStatusLines);
  const more = lines.length - shown.length;
  return [...shown, ...(more > 0 ? [`And ${more} more.`] : [])].join(" ");
}

/**
 * Where a task runs, said after "your request": nothing for the general folder, else the
 * project's folder, as "your Varys project" for one named after Varys.
 */
function spokenPlace(folder: string | undefined, home: string | undefined): string {
  if (folder === undefined || folder === home) return "";
  return plainFolder(folder) ? " in your Varys project" : ` in ${basename(folder)}`;
}

/**
 * What Varys says to "what's running?": only what is running or waits for the user, a few
 * short lines. A task Varys started is "your request" rather than words from the transcript,
 * which are often half a sentence; a routine is called by its name.
 */
export function spokenStatus(
  sessions: readonly AgentStatus[],
  shelf: readonly ShelfEntry[],
  now: number,
  home?: string,
): string {
  const busy = sessions.filter(hasNews);
  // Two sessions of one name are told apart by their first request.
  const names = busy.map((agent) => agent.name.toLowerCase());
  const lines = busy.map((agent) => {
    const twin = names.filter((name) => name === agent.name.toLowerCase()).length > 1;
    const topic = agent.topic;
    const name = spokenName(
      twin && topic !== undefined && !agent.name.includes(topic)
        ? `${agent.name}, ${topic}`
        : agent.name,
    );
    if (agent.state === "approval") return `${name} needs your approval.`;
    const since = agent.workingSince;
    return since === undefined
      ? `${name} is working.`
      : `${name} is working, ${spokenDuration(now - since)} in.`;
  });
  const places = new Set<string>();
  for (const entry of shelf) {
    if (entry.kind !== "task" || now - entry.at > statusWindowMs) continue;
    if (entry.state !== "working" && entry.state !== "approval") continue;
    let who: string;
    if (entry.id.startsWith(taskIdPrefix)) {
      const where = spokenPlace(entry.folder, home);
      who = `${places.has(where) ? "Another request" : "Your request"}${where}`;
      places.add(where);
    } else {
      who = `The ${entry.title.replace(/[-_]+/g, " ")} routine`;
    }
    if (entry.state === "approval") {
      lines.push(`${who} needs your approval.`);
      continue;
    }
    const doing = entry.note === undefined ? "" : `, ${entry.note}`;
    lines.push(sentence(`${who} is still going, ${spokenDuration(now - entry.since)} in${doing}`));
  }
  if (lines.length === 0) return "Nothing is running.";
  const shown = lines.slice(0, maxSpokenLines);
  const more = lines.length - shown.length;
  return [...shown, ...(more > 0 ? [`And ${more} more.`] : [])].join(" ");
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

/**
 * The live voice hands on what the user said, and this decides where it goes: Varys's own
 * business (devices, status, stopping), an open session through the switchboard, a new task
 * in a project folder, or else the conversation's own task, where follow-ups keep their
 * context. Open sessions get the user's words only; a new task gets them with the profile.
 */
/** Varys's name, said on its own and as it is often misheard. */
const nameOnly =
  /^(?:hey |hi |ok |okay )?(?:varys|varis|varies|various|very|verys|vary|baris|barys|paris|ferris)[\s.,!?]*$/i;

/** The user means a chat they already have, not a new task. */
const sameChat =
  /\b(?:same|that|this|my|the|existing|running|open|current) (?:chat|thread|conversation|session|agent)\b/i;

/** Words that only carry on the request before: "and…", "also…", "make it shorter". */
const followUp =
  /^(?:(?:and|also|plus|then|but|actually|oh and)\b|(?:make|change|send|push|fix|add|remove|undo|shorten|keep|try) (?:it|that|this|them)\b)/i;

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
  /** Words for a task waiting for the user to say which of several folders they meant. */
  let choice: { words: string; folders: string[]; at: number } | undefined;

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
    return line === undefined ? undefined : { say: line };
  };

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

  /** "the game add a pause menu" → the game folder and "add a pause menu". */
  const inFolder = (rest: string): Promise<Routed> | Routed => {
    const words = rest.split(/\s+/);
    for (let count = Math.min(maxNameWords, words.length - 1); count >= 1; count -= 1) {
      const name = words
        .slice(0, count)
        .join(" ")
        .replace(/[,:;]$/, "");
      const found = parts.folders().filter((folder) => folderMatches(name, folder));
      if (found.length === 0) continue;
      const task = words
        .slice(count)
        .join(" ")
        .replace(/^[,:;-]\s*/, "")
        .replace(/^(?:to|and)\s+/i, "")
        .trim();
      if (task === "") return { say: "What should the task be?" };
      // Never guess between folders: the user says which.
      if (found.length > 1) {
        choice = { words: task, folders: found, at: now() };
        return {
          say: `There are ${found.length}: ${found.map(describeFolder).join(", or ")}. Which one?`,
        };
      }
      return startTask(task, found[0] as string);
    }
    const name = rest.split(/[,:;]/)[0]?.split(/\s+/).slice(0, 2).join(" ") ?? rest;
    return { say: `I don't know a project called ${name.replace(/^the\s+/i, "")}.` };
  };

  return {
    async route(said, state) {
      const words = said.trim().replace(lead, "").trim();
      if (words === "") return { say: "" };
      // "Very." on its own is Varys's name, misheard: the user is getting its attention.
      if (nameOnly.test(words)) return { say: "Yes?" };

      const open = choice;
      choice = undefined;
      if (open !== undefined && now() - open.at <= 2 * 60_000) {
        const folder = pickFolder(words, open.folders);
        if (folder !== undefined) return startTask(open.words, folder);
        parts.log?.("the user didn't pick one of the folders; dropped the task");
      }

      if (state.working && stopTask.test(words)) return { stop: true };
      const clock = clockAnswer(words, new Date(now()));
      if (clock !== undefined) return { say: clock };
      if (whatsRunning.test(words)) {
        return { say: spokenStatus(parts.sessions(), parts.shelf(), now(), parts.home) };
      }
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
        choice = { words: said.trim(), folders: named.map((project) => project.folder), at: now() };
        const names = named.map((project) => project.name);
        return { say: `Your ${names.slice(0, -1).join(", ")} or ${names.at(-1)}?` };
      }
      if (named[0] !== undefined) return inProject(said.trim(), words, named[0].folder);

      // "And make it shorter" right after a project request goes on there. Anything else that
      // names no project goes to the conversation's own task, in the general folder: it knows
      // the projects, and hands a request on to one when that is meant.
      // "Back to the general chat": the project is left, here and for the general chat.
      const general = toGeneral.test(words);
      if (general) {
        current = undefined;
        recent = undefined;
      }
      // The user answers the question a project's chat just asked them: it goes back there.
      const answered = general ? undefined : parts.answered?.();
      if (answered?.question === true && now() - answered.at <= replyMs) {
        current = answered.folder;
        currentAt = now();
        remember(answered.folder, said.trim());
        const chat = await toChat(said.trim(), answered.folder, {
          fresh: false,
          title: taskName(words),
        });
        if (chat !== undefined) return chat;
      }
      const following =
        current !== undefined && now() - currentAt <= followMs && followUp.test(words);
      if (following && current !== undefined) {
        currentAt = now();
        remember(current, said.trim());
        const chat = await toChat(said.trim(), current, { fresh: false, title: taskName(words) });
        if (chat !== undefined) return chat;
      }
      // Claude gets the user's words as they said them, "and tomorrow?" included.
      return {
        answer: parts.task(said.trim(), {
          ...(following && current !== undefined ? { folder: current } : {}),
          fresh: false,
          title: taskName(words),
        }),
        ...(parts.steer === undefined ? {} : { steer: parts.steer }),
      };
    },

    conversationEnded() {
      current = undefined;
      choice = undefined;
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
