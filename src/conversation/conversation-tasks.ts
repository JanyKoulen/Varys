import { existsSync } from "node:fs";
import { basename } from "node:path";
import { createVoiceDelegate, type VoiceDelegate } from "../agents/voice-delegate.js";
import type { AgentRegistry, AgentStatus } from "../chats/agent-registry.js";
import type { Projects } from "../chats/projects.js";
import type { Switchboard } from "../chats/switchboard.js";
import { spokenName, spokenPassed } from "../chats/switchboard-words.js";
import { clockTime } from "../core/clock.js";
import { defined } from "../core/defined.js";
import type { Agent, AgentReply, ShownChat, ToolGrant } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { varysToolName } from "../core/varys-tools.js";
import type { DayBook } from "../memory/day-session.js";
import type { RecentEvents } from "../memory/recent-events.js";
import type { Shelf, TaskSession } from "../memory/shelf.js";
import { type Places, useByVoice } from "../server/places.js";
import type { ConversationLog } from "./conversation-log.js";
import {
  createRouter,
  type Router,
  type StartTask,
  sessionsNote,
  statusReport,
  stoppedReply,
  type TaskRun,
  taskName,
} from "./conversation-router.js";
import type { LiveVoiceParts } from "./live-voice-parts.js";

// The agent tasks a conversation hands requests to: the day's task in the general folder, where
// follow-ups keep their context, and a task per project folder. They are started ahead of the first
// words so the first answer comes sooner, and each turn is given what changed since the last (open
// sessions, what happened, the projects). It sees the running Varys only through `TaskHost`, never
// the app itself.

/**
 * What the tasks use of the running Varys, as its `App` in src/app has them: the conversation
 * code sees only these parts, never the app itself.
 */
export interface TaskHost {
  /** The user's Claude Code and Codex sessions. */
  agents: AgentRegistry;
  /** Passes words to the user's sessions and says what they answer. */
  switchboard: Switchboard;
  /** The user's sessions and the tasks Varys started over the last day. */
  shelf: Shelf;
  recent: RecentEvents;
  /** What the user, Varys and sessions said lately. */
  conversation: ConversationLog;
  speak(text: string): Promise<void>;
  log(line: string): void;
  /** Logged with --verbose, otherwise only in the trace file. */
  trace(line: string): void;
  /** Long text for the trace file only. */
  record(text: string): void;
  /** An agent run Varys started has finished: counts its tokens and adds it to the timeline. */
  ran(agent: string, reply: AgentReply, line: string, folder?: string): void;
  /** Runs a task Varys started in `folder`, keeping it on the shelf with its session. */
  task(
    title: string,
    work: (note: (text: string) => void) => Promise<string>,
    folder?: string,
    session?: () => TaskSession,
    chat?: string,
  ): Promise<string>;
  /** Runs the `user_said` routines whose phrases are in the words; false when none fits. */
  fireSpoken(words: string, deviceId?: string): boolean;
}

export interface ConversationTasksParts {
  /** Undefined until the app has started. */
  app: () => TaskHost | undefined;
  /** The agent that runs in a folder: Varys's own, or a project's for a task started there. */
  agentIn: (folder: string) => Agent | undefined;
  /** Varys's own folder, where the conversation's task runs. */
  home: string;
  /**
   * Where the conversation in Varys's own folder is kept for the day: one agent session holds
   * everything said to Varys that day, and carries on after a restart.
   */
  day?: DayBook;
  /** Which agent it is, e.g. "claude-code", for the timeline. */
  agentName: string;
  /** What voice requests may use: the user's own agent settings by default. */
  tools: ToolGrant[];
  /** Varys's profile of the user, which every new task gets. */
  profile: () => Promise<string>;
  places: Pick<Places, "choose">;
  /**
   * The live picture of every place, as the `now` tool gives it: the devices on and in use, who
   * is in view and what is heard. Each turn gets it, so the agent doesn't have to look it up.
   */
  room?: () => string;
  /** Project folders the user's places name, where a task may start too. */
  placeFolders: () => string[];
  /** The user's projects, so requests about one run in its folder. */
  projects?: Pick<Projects, "list" | "named">;
  /** Claude Code sessions saved for a folder, newest first: the user's chats there. */
  savedSessions?: (folder: string) => Promise<string[]>;
  /**
   * Whether a request about a project may go into a chat the user can see: one they have open
   * there, or a new one in the agent's own list of sessions. Only once Varys's hooks are in the
   * agent's settings, which is how Varys hears such a chat finish and passes it what the user
   * says next. Without it, the request runs in Varys's own chat there.
   */
  visibleChats?: () => Promise<boolean>;
  now?: () => number;
}

/** Claude's side of conversations: where the words go and the tasks they start. */
export interface ConversationTasks {
  route: LiveVoiceParts["route"];
  /** The conversation's own task, in Varys's folder. */
  delegate(): VoiceDelegate | undefined;
  /**
   * Starts Claude ahead of the first words, e.g. as a conversation opens: in the general folder,
   * and in the project the user was just working in, where a request is likely to go.
   */
  warm(): void;
  /** A conversation closed. */
  ended(): void;
  /**
   * Claude's answer was let go before it was said, as the user went on: today's chat is told,
   * since it thinks the user heard it.
   */
  unsaid(answer: string): void;
  /** Forgets every task's context, for "start fresh". */
  reset(): Promise<void>;
  /**
   * Closes the process holding today's chat, unless it is answering, so the Claude desktop app
   * can open it. False while it answers.
   */
  letGo(): Promise<boolean>;
  /**
   * Claude, in the general folder, found the request is about a project: it runs there, and its
   * answer is said when it comes. `name` names a new chat for it. Resolves with what Claude
   * tells the user meanwhile.
   */
  handOff(project: string, request: string, sameChat?: boolean, name?: string): Promise<string>;
  /** Stops the agent processes kept running for conversations, as Varys stops. */
  close(): Promise<void>;
}

/**
 * The first message of a chat Varys starts for the user's words: their words, then how Varys
 * passes on what the chat answers. The chat keeps the detail; the user hears the headline.
 */
function visiblePrompt(words: string): string {
  return `${words.trim()}\n\n(Said out loud to Varys, which started this chat for it. Work here as usual: the user can open this chat and read it. Varys says the first sentence of your last message out loud, so start that message with the outcome in one plain sentence, and end with a short question only when you need their decision.)`;
}

/** A project as Varys says it: "the Varys project" rather than "Varys", which is Varys itself. */
function spokenProject(name: string): string {
  return /^varys$/i.test(name.trim()) ? "the Varys project" : name.trim();
}

/** Where the user's words about a project went, in a chat they can see. */
type ChatOutcome =
  /**
   * Into a chat that was there: the one the project's last request went to (`again`), or one
   * they had open.
   */
  | { kind: "passed"; chat: AgentStatus; again: boolean }
  /** Into a new chat, or their latest one carried on, in the agent's own list of sessions. */
  | { kind: "started"; open: string; resumed: boolean };

/** What a project chat is told when the user's words to it were meant for Varys's own chat. */
const withdrawNote =
  "Sorry, my last message was meant for another chat, not this one. Please don't act on it, and if you already started, stop there.";

/** How long a chat Varys just started has to report itself through its hooks. */
const registerMs = 15_000;
const registerPollMs = 250;

/** The projects, for the general task's background: where to hand a request on. */
function projectsNote(projects: readonly { name: string; about?: string }[]): string {
  if (projects.length === 0) return "";
  const listed = projects
    .slice(0, 30)
    .map((project) => `${project.name}${project.about === undefined ? "" : ` (${project.about})`}`)
    .join("; ");
  return `The user's projects, each with its own folder: ${listed}. If the request is about one of them (its code, a PR, its files, or work on it), don't do it here: hand it on with the varys handoff tool, then say in a few words where it went. Decide from what they say whether it belongs in their own chat there: set same_chat when they ask for "the same chat", "that thread" or "the agent", or when it carries on something they are working on or planning there; leave it off for a task that stands on its own, like "check this video and write a note about it", which gets a new chat. To pass something to an open session that isn't a project's, use the varys tell tool.`;
}

/**
 * The project the user last had Varys work in, for the general task's background: a request
 * that carries that work on goes back there, even when it names nothing.
 */
export function recentProjectNote(name: string, words: string, minutesAgo: number): string {
  const when = minutesAgo < 1 ? "just now" : `${Math.round(minutesAgo)} min ago`;
  const asked = words.length > 160 ? `${words.slice(0, 159)}…` : words;
  return `The user was last working in the project ${name} through Varys (${when}), asking: "${asked}". If this request carries on that work or is about ${name}, even without naming it, hand it on to ${name} with same_chat. Anything else, answer here as usual.`;
}

const dayMs = 24 * 3_600_000;

/** Whether two paths name the same folder: one of them may end in stray space. */
function sameFolder(a: string | undefined, b: string): boolean {
  return a !== undefined && a.trimEnd() === b.trimEnd();
}

/** Something Varys did with the user's words outside today's chat, or something that failed. */
export interface Happened {
  at: number;
  line: string;
}

/** How many such lines are kept, and for how long. */
const happenedKept = 8;
const happenedMs = 30 * 60_000;

/** Words as a line quotes them: on one line, and short. */
function quoted(words: string, max = 120): string {
  const flat = words.replace(/\s+/g, " ").trim();
  return `"${flat.length > max ? `${flat.slice(0, max - 1)}…` : flat}"`;
}

/**
 * What Varys did lately outside today's chat, for its background: where the user's words went
 * and what failed, and why, so Claude can answer "what just happened?".
 */
export function happenedNote(lines: readonly Happened[]): string {
  if (lines.length === 0) return "";
  const listed = lines.map((each) => `- ${clockTime(each.at)} ${each.line}`).join("\n");
  return `What Varys did lately outside this chat, for when the user asks what happened or where their words went:\n${listed}`;
}

/**
 * A connector's name as the user's setup calls it, for an MCP tool: "Gmail" for
 * `mcp__claude_ai_Gmail__search_threads`, "google calendar" for
 * `mcp__google_calendar__list_events`. Undefined when the name says nothing a person would say.
 */
function connectorName(tool: string): string | undefined {
  const server = /^mcp__(.+?)__/.exec(tool)?.[1];
  if (server === undefined) return undefined;
  const words = server
    // Claude Code's prefixes for claude.ai connectors and for a plugin's servers.
    .replace(/^claude_ai_/i, "")
    .replace(/^plugin_[^_]+_/i, "")
    .split(/[-_\s]+/)
    .filter((word) => word !== "" && !/^(?:mcp|server)$/i.test(word));
  if (words.length === 0 || words.length > 4) return undefined;
  return words.join(" ");
}

/** What a tool call says the task is doing, e.g. "using Gmail", for "how's it going?". */
export function toolActivity(tool: string): string {
  if (tool.startsWith("mcp__claude-in-chrome__")) return "using the browser";
  const varys = varysToolName(tool);
  if (varys === "look" || varys === "now") return "looking around";
  if (varys === "watch") return "watching";
  if (varys !== undefined) return "talking to you";
  if (tool.startsWith("mcp__")) {
    const connector = connectorName(tool);
    return connector === undefined ? "using a connector" : `using ${connector}`;
  }
  // Claude Code's tool names, and Codex's.
  if (tool === "Bash" || tool === "shell") return "running commands";
  if (tool === "WebSearch" || tool === "WebFetch" || tool === "web_search") {
    return "searching the web";
  }
  if (tool === "Read" || tool === "Grep" || tool === "Glob") return "reading files";
  if (tool === "Edit" || tool === "Write" || tool === "file_change") return "editing files";
  if (tool === "Agent" || tool === "Task") return "working with a helper";
  return "working on it";
}

export function createConversationTasks(parts: ConversationTasksParts): ConversationTasks {
  const now = parts.now ?? Date.now;
  const delegates = new Map<string, VoiceDelegate>();
  let router: Router | undefined;
  /** When a request handed on to a project last went into the chat the user has open there. */
  const passedToOpen = new Map<string, number>();
  /**
   * The chat each project's last request went into, by folder: its session id, or the start of
   * it (Claude Code's short id) until its hooks report the whole id, and when.
   */
  const lastChat = new Map<string, { session: string; at: number }>();
  /** What happened lately outside today's chat, and whether that chat was told yet. */
  const happened: (Happened & { told: boolean })[] = [];
  const happen = (line: string) => {
    happened.push({ at: now(), line, told: false });
    happened.splice(0, Math.max(0, happened.length - happenedKept));
  };
  /** What today's chat hasn't been told yet, once. */
  const untold = (): string => {
    const news = happened.filter((each) => !each.told && now() - each.at <= happenedMs);
    for (const each of happened) each.told = true;
    return happenedNote(news);
  };
  /** A project by its folder, as the user calls it. */
  const projectAt = (folder: string) =>
    parts.projects?.list().find((each) => sameFolder(each.folder, folder)) ?? {
      name: basename(folder),
      folder,
    };
  /** Sessions Varys ran as its own tasks, which aren't the user's chats. */
  const ownTasks = (app: TaskHost) =>
    new Set(
      app.shelf
        .entries()
        .flatMap((entry) =>
          entry.sessionId === undefined || entry.userChat === true ? [] : [entry.sessionId],
        ),
    );

  /**
   * The user's chats open in `folder` that take messages: not ended, and not a task Varys ran
   * there itself.
   */
  const userChatsIn = (app: TaskHost, folder: string, ours = ownTasks(app)): AgentStatus[] =>
    app.agents
      .list()
      .filter(
        (agent) =>
          sameFolder(agent.folder, folder) &&
          agent.socket !== undefined &&
          agent.state !== "ended" &&
          (agent.sessionId === undefined || !ours.has(agent.sessionId)),
      );

  /** The most recently active of `chats`. */
  const mostRecent = (chats: AgentStatus[]): AgentStatus | undefined =>
    chats.sort((a, b) => b.lastActive - a.lastActive)[0];

  /**
   * Runs a project's task the conversation doesn't wait for: its answer is said when it comes,
   * and a failure is logged.
   */
  const answerLater = (app: TaskHost, project: { name: string }, run: TaskRun): void => {
    void run(() => {}, new AbortController().signal)
      .then((answer) =>
        answer === "" ? undefined : app.speak(`${spokenName(project.name)} says: ${answer}`),
      )
      .catch((error: unknown) => app.log(`${project.name} failed: ${errorMessage(error)}`));
  };

  /** Whether a project's requests go into chats the user can see, rather than Varys's own. */
  const visibleIn = async (folder: string): Promise<boolean> =>
    parts.visibleChats !== undefined &&
    parts.agentIn(folder)?.startVisible !== undefined &&
    (await parts.visibleChats().catch(() => false));

  /**
   * The chat there that takes the user's words: the one the project's last request went into,
   * even while it works, since they carry that on; else the one the user had open there most
   * recently that isn't busy with something of its own. Only chats that take messages.
   */
  const chatIn = async (app: TaskHost, folder: string): Promise<AgentStatus | undefined> => {
    const ours = ownTasks(app);
    const open = () => userChatsIn(app, folder, ours);
    const last = lastChat.get(folder.trimEnd());
    if (last !== undefined) {
      const isLast = (agent: AgentStatus) => agent.sessionId?.startsWith(last.session) === true;
      let found = open().find(isLast);
      // Started moments ago: its hooks haven't reported it yet.
      while (found === undefined && now() - last.at < registerMs) {
        await new Promise((resolve) => setTimeout(resolve, registerPollMs));
        found = open().find(isLast);
      }
      if (found !== undefined) return found;
    }
    return mostRecent(
      open().filter((agent) => agent.state !== "working" && agent.state !== "approval"),
    );
  };

  /**
   * Puts the user's words about a project into a chat there they can see, read and type in: the
   * chat its last request went to, or one they have open (unless `fresh`), else a new chat in
   * the agent's own list of sessions, or their latest chat there carried on (`resume`). Its
   * outcome is said when it finishes. Undefined when no such chat can take it: the request then
   * runs in Varys's own chat there.
   */
  const intoChat = async (
    project: { name: string; folder: string },
    words: string,
    options: { fresh: boolean; name: string; resume?: string },
  ): Promise<ChatOutcome | undefined> => {
    const app = parts.app();
    if (app === undefined || !(await visibleIn(project.folder))) return undefined;
    const folder = project.folder.trimEnd();
    if (!options.fresh) {
      const chat = await chatIn(app, project.folder);
      const before = lastChat.get(folder);
      const again = before !== undefined && chat?.sessionId?.startsWith(before.session) === true;
      if (chat !== undefined) {
        const passed = await app.switchboard.tellAgent(chat, words);
        if (passed.result === "sent") {
          if (chat.sessionId !== undefined)
            lastChat.set(folder, { session: chat.sessionId, at: now() });
          router?.follow(project.folder, words);
          app.log(`passed it to ${chat.name}, the user's chat in ${project.name}`);
          return { kind: "passed", chat, again };
        }
      }
    }
    const agent = parts.agentIn(project.folder);
    if (agent?.startVisible === undefined) return undefined;
    const started = await agent.startVisible({
      prompt: visiblePrompt(words),
      name: options.name,
      tools: parts.tools,
      ...defined({ resume: options.resume }),
    });
    if (!started.ok) {
      app.log(
        `couldn't start a chat in ${project.name} the user can open (${started.reason}); running it in Varys's own chat there`,
      );
      happen(
        `couldn't start a chat in ${project.name} the user can open (${started.reason}), so ran ${quoted(words)} in Varys's own background chat there`,
      );
      return undefined;
    }
    app.switchboard.expectOutcome(started.id);
    // The name it has in the agent's list tells it apart, never the first words of the request.
    app.agents.title(started.id, options.name);
    lastChat.set(folder, { session: started.id, at: now() });
    router?.follow(project.folder, words);
    app.log(`started a chat in ${project.name} for the user: ${started.open}`);
    app.conversation.add(
      "varys",
      options.name,
      "started",
      basename(project.folder),
      project.folder,
      options.resume === undefined ? "new chat" : "your chat",
    );
    return { kind: "started", open: started.open, resumed: options.resume !== undefined };
  };

  const delegateIn = (folder = parts.home): VoiceDelegate | undefined => {
    const app = parts.app();
    if (app === undefined) return undefined;
    const known = delegates.get(folder);
    if (known !== undefined) return known;
    const agent = parts.agentIn(folder);
    if (agent === undefined) return undefined;
    /** The user's open sessions as this task was last told them. */
    let toldSessions: string | undefined;
    /** Where today's chat shows in the Claude app, once it does, and whether Claude knows. */
    let todayChat: { name: string; url: string; told: boolean } | undefined;
    /** How Claude can show the user today's chat, said once it shows. */
    const todayNote = (): string => {
      if (todayChat === undefined || todayChat.told) return "";
      todayChat.told = true;
      return `This conversation is listed in the user's Claude app as "${todayChat.name}", where they can read it and type in it. To show it to them, open ${todayChat.url}`;
    };
    const home = folder === parts.home;
    /**
     * What each turn is told about the user's chats and Varys's own work: all of it on a first
     * turn, then only what changed.
     */
    const chatsBackground = (followUp: boolean): string => {
      const sessions = sessionsNote(app.agents.list());
      const today = home ? todayNote() : "";
      // What happened elsewhere since the last turn: where words went, and what failed, and
      // what chats said that is kept for when the user checks in.
      const lately = home
        ? [untold(), app.switchboard.heldNote()].filter((each) => each !== "").join("\n\n")
        : "";
      if (followUp) {
        // Earlier turns already have the rest. A session the user opened, or one that finished,
        // since then is news: without it Claude can't pass words to it or say what it answered.
        if (sessions === toldSessions) return [today, lately].filter(Boolean).join("\n\n");
        toldSessions = sessions;
        const how = home
          ? " To pass something on to one of them, use the varys tell tool, or handoff with same_chat for a project's chat."
          : "";
        const open =
          sessions === ""
            ? "The user has no open agent sessions now."
            : `The user's open agent sessions now: ${sessions}${how}`;
        return [[today, open].join("\n").trim(), lately].filter(Boolean).join("\n\n");
      }
      toldSessions = sessions;
      const status = statusReport(app.agents.list(), app.shelf.entries(), now());
      // Only the general task hands requests on; a project's task stays in its folder.
      if (!home) return status;
      const projects = parts.projects?.list() ?? [];
      const notes = [status, projectsNote(projects)];
      const recent = router?.recentProject();
      if (recent !== undefined) {
        const name =
          projects.find((project) => project.folder === recent.folder)?.name ??
          basename(recent.folder);
        notes.push(recentProjectNote(name, recent.words, (now() - recent.at) / 60_000));
      }
      return [today, ...notes, lately].filter((each) => each !== "").join("\n\n");
    };
    /** The live picture of every place, on every turn: it changes between turns. */
    const roomNote = (): string => {
      const room = parts.room?.() ?? "";
      return room === "" ? "" : `Right now, from Varys's senses:\n${room}`;
    };
    const delegate = createVoiceDelegate({
      agent,
      tools: parts.tools,
      // Varys says the answer as it is written, and records it then.
      recent: { ...app.recent, recordSpoken: () => {} },
      profile: parts.profile,
      background: (followUp) =>
        [roomNote(), chatsBackground(followUp)].filter((each) => each !== "").join("\n\n"),
      trace: (line) => app.trace(line),
      record: (text) => app.record(text),
      ...(home && parts.day !== undefined
        ? {
            day: parts.day,
            // Today's chat is listed with the user's own, so they can read along and type in it.
            onShown: (shown: ShownChat, name: string) => {
              if (!shown.ok) {
                app.log(`today's chat can't show in the Claude app: ${shown.reason}`);
                return;
              }
              if (todayChat?.url !== shown.url) todayChat = { name, url: shown.url, told: false };
              app.log(`today's chat shows in the Claude app as "${name}": ${shown.url}`);
            },
            onTyped: (words: string) => {
              app.conversation.add("you", words, "sent", "today's chat");
              app.log("you typed in today's chat; its answer is there, so Varys says nothing");
            },
          }
        : {}),
      onReply: (reply) => {
        app.ran(parts.agentName, reply, "voice request done", folder);
        // The user heard a short line; Claude gets the reason, for "what just happened?".
        if (!reply.ok && reply.error !== undefined && reply.error !== "cancelled") {
          const where = home
            ? "This chat's last turn"
            : `Varys's own chat in ${projectAt(folder).name}`;
          const why = reply.detail === undefined ? "" : `: ${quoted(reply.detail, 240)}`;
          happen(`${where} failed (${reply.error})${why}`);
        }
      },
      // Claude reporting by itself, e.g. once background work is done: said when it comes.
      onUnprompted: (spoken) => {
        app.conversation.add(folder === undefined ? "varys" : basename(folder), spoken);
        void app.speak(spoken).catch(() => {});
      },
      now,
    });
    delegates.set(folder, delegate);
    return delegate;
  };

  /**
   * With no agent of Varys's own (`agent.default: "none"`), the user's words go to a session
   * they have open: their chat in the project they named, else the one they last talked to
   * through Varys, or the latest that takes messages. Its answer is said when it comes.
   */
  const toOpenSession = async (
    app: TaskHost,
    words: string,
    project: { name: string; folder: string } | undefined,
  ): Promise<string> => {
    const session =
      project === undefined ? app.agents.match()[0] : await chatIn(app, project.folder);
    if (session === undefined) {
      app.log(`no agent of Varys's own, and no open session to pass it to: "${words}"`);
      const line =
        project === undefined
          ? spokenPassed({ result: "none" })
          : `No session is open in ${spokenProject(project.name)} to pass that to.`;
      app.conversation.add("varys", line);
      return line;
    }
    const passed = await app.switchboard.tellAgent(session, words);
    if (passed.result === "sent") {
      app.log(`passed it to ${session.name}, as Varys starts no agent of its own`);
      if (project !== undefined) router?.follow(project.folder, words);
    }
    const line = spokenPassed(passed);
    app.conversation.add("varys", line);
    return line;
  };

  const task: StartTask = (words, { folder, fresh, title, resume }) => {
    return async (onText, signal) => {
      const app = parts.app();
      // A project's folder may have moved or been renamed since it was listed.
      const project = parts.projects?.list().find((each) => each.folder === folder);
      if (project !== undefined && !existsSync(project.folder)) {
        app?.log(`can't run it in ${project.folder}: that folder isn't there`);
        return `I can't find the folder for ${project.name}. Check its line in projects.md.`;
      }
      if (app === undefined) return "Varys is still starting.";
      const delegate = delegateIn(folder);
      // Varys starts no agent of its own: the words go to a session the user has open.
      if (delegate === undefined) {
        const there =
          folder === undefined || sameFolder(folder, parts.home)
            ? undefined
            : (project ?? { name: basename(folder), folder });
        return toOpenSession(app, words, there);
      }
      if (fresh) await delegate.reset();
      if (resume !== undefined) await delegate.continueFrom(resume);
      const where = folder ?? parts.home;
      const sessionId = delegate.sessionId;
      // Shown in the view: whether the words went into a chat that was already going.
      const chat =
        resume !== undefined ? "your chat" : sessionId() === undefined ? "new chat" : "same chat";
      const answer = await app.task(
        title,
        (note) => delegate(words, onText, signal, (tool) => note(toolActivity(tool))),
        where,
        () => {
          // A fresh task has no session until the agent answers; a follow-up has its own.
          const id = sessionId();
          return {
            ...defined({ sessionId: id }),
            ...(resume !== undefined && id === resume ? { userChat: true } : {}),
            // Which agent the task's session can be reopened with.
            harness: parts.agentName,
          };
        },
        chat,
      );
      // Claude's answer in the conversation's own task is said in Varys's voice.
      app.conversation.add(folder === undefined ? "varys" : basename(folder), answer);
      return answer;
    };
  };

  return {
    route(words, state) {
      const app = parts.app();
      if (app === undefined) return Promise.resolve({ say: "Varys is still starting." });
      router ??= createRouter({
        // "Use the phone camera" is Varys's own business, without a run of the agent.
        use: (said) => useByVoice(parts.places, said),
        // Words for a session go straight to it, without a run of Claude.
        switchboard: app.switchboard,
        folders: () => {
          const used = app.agents.active(dayMs).flatMap((agent) => agent.folder ?? []);
          return [...new Set([...used, ...parts.placeFolders()])].filter(
            (folder) => folder !== parts.home,
          );
        },
        task: (words, options) => {
          // Words said to today's chat land there; elsewhere is news for it.
          if (options.folder !== undefined && !sameFolder(options.folder, parts.home)) {
            happen(
              `${quoted(words)} went to Varys's own background chat in ${projectAt(options.folder).name}${options.resume === undefined ? "" : ", carrying on the user's chat there"}`,
            );
          }
          return task(words, options);
        },
        // Words about a project go into a chat there the user can see, when the agent has one.
        toProject: async (folder, words, { fresh, title }) => {
          const project = projectAt(folder);
          const done = await intoChat(project, words, { fresh, name: title });
          if (done === undefined) return undefined;
          const place = spokenProject(project.name);
          if (done.kind === "started") {
            happen(
              `${quoted(words)} went to ${done.resumed ? "the user's latest chat" : `a new chat, "${title}",`} in ${project.name}, which they can open with ${done.open}`,
            );
            return `Okay, I started a chat for it in ${place}.`;
          }
          happen(`${quoted(words)} went to ${done.chat.name}, the user's chat in ${project.name}`);
          return done.again ? `Sent to ${place}.` : `Okay, I passed it to your chat in ${place}.`;
        },
        // "No, that was for you": the chat the words went to is told to leave them.
        withdraw: (folder) => {
          const last = lastChat.get(folder.trimEnd());
          const chat =
            last === undefined
              ? undefined
              : app.agents
                  .list()
                  .find((agent) => agent.sessionId?.startsWith(last.session) === true);
          if (chat === undefined) {
            app.log(`couldn't find the chat in ${basename(folder)} to take the user's words back`);
            happen(
              `the user said their last words were meant for this chat, not ${projectAt(folder).name}, but Varys couldn't find that chat to take them back`,
            );
            return;
          }
          happen(
            `the user said their last words were meant for this chat, not ${chat.name} in ${projectAt(folder).name}: Varys asked that chat to drop them and brought them here`,
          );
          void app.switchboard.withdraw(chat, withdrawNote);
        },
        // A project chat that just asked the user something: their next words likely answer it.
        answered: () => {
          const last = app.switchboard.lastAnswer();
          const folder = last?.agent.folder;
          if (last === undefined || folder === undefined || sameFolder(folder, parts.home)) {
            return undefined;
          }
          return { folder, at: last.at, question: last.question };
        },
        // Words said while Claude works join its request in the folder they are about: a
        // project's follow-up its task there, anything else the general chat's.
        steer: (words, folder = parts.home) => delegates.get(folder)?.steer(words) === true,
        routine: (said, deviceId) => app.fireSpoken(said, deviceId),
        ...(parts.projects === undefined
          ? {}
          : { projects: (said: string) => parts.projects?.named(said) ?? [] }),
        log: (line) => app.log(line),
        now,
      });
      app.conversation.add("you", words);
      return router.route(words, state).then((routed) => {
        if ("say" in routed) app.conversation.add("varys", routed.say);
        if ("stop" in routed) app.conversation.add("varys", stoppedReply);
        return routed;
      });
    },
    delegate: () => delegateIn(),
    warm() {
      delegateIn()?.warm();
      const recent = router?.recentProject();
      if (recent !== undefined && recent.folder !== parts.home) delegateIn(recent.folder)?.warm();
    },
    ended() {
      router?.conversationEnded();
    },
    unsaid(answer) {
      happen(
        `Varys didn't say the answer ${quoted(answer, 200)}: the user went on to something new before it was said, so they haven't heard it`,
      );
    },
    async reset() {
      await Promise.all([...delegates.values()].map((delegate) => delegate.reset()));
    },
    letGo: async () => (await delegates.get(parts.home)?.letGo()) ?? true,
    async close() {
      await Promise.all([...delegates.values()].map((delegate) => delegate.close()));
    },

    async handOff(name, request, sameChat = false, chatName) {
      const app = parts.app();
      if (app === undefined) return "Varys is still starting.";
      const wanted = name.trim().toLowerCase();
      const projects = parts.projects?.list() ?? [];
      const project =
        projects.find((each) => each.name.toLowerCase() === wanted) ??
        (parts.projects?.named(name) ?? [])[0];
      if (project === undefined) {
        const known = projects.map((each) => each.name).join(", ");
        return `There is no project called ${name}.${known === "" ? "" : ` Projects: ${known}.`}`;
      }
      const recent = router?.recentProject();
      router?.follow(project.folder, request);
      const title = chatName?.trim() || taskName(request);

      // A chat the user can see: the one this project's last request went into, or one they have
      // open there; a task of its own gets a new one. "The same chat" with none open carries on
      // their latest chat there.
      if (await visibleIn(project.folder)) {
        const saved = sameChat ? ((await parts.savedSessions?.(project.folder)) ?? []) : [];
        const ours = ownTasks(app);
        const latest = saved.find((id) => !ours.has(id));
        const chat = await intoChat(project, request, {
          fresh: !sameChat,
          name: title,
          ...defined({ resume: latest }),
        });
        if (chat?.kind === "passed") {
          passedToOpen.set(project.folder.trimEnd(), now());
          return `Passed to ${chat.chat.name}, the user's chat in ${project.name}: they can open it in Claude Code and read it there. Its outcome is said when it finishes; tell the user in a few words.`;
        }
        if (chat?.kind === "started") {
          return chat.resumed
            ? `Carried on in the user's latest chat in ${project.name}, which is listed in their Claude Code sessions, where they can open it and type in it. Its outcome is said when it finishes; tell the user in a few words where it went.`
            : `Started a new chat for it in ${project.name}, listed in the user's Claude Code sessions, where they can open it and type in it. Its outcome is said when it finishes; tell the user in a few words where it went.`;
        }
      }

      /** Sessions Varys started itself, which aren't the user's chats. */
      const ours = ownTasks(app);
      // The chat the user had open there most recently (Claude Code, which takes messages).
      const open = mostRecent(userChatsIn(app, project.folder, ours));

      // "The same chat" is the one the user saw last: their open chat there, unless Varys's own
      // task there is newer. Their chat is newer when it did something after Varys's task, or
      // when the last request handed on went into it.
      const varysAt =
        recent !== undefined && sameFolder(recent.folder, project.folder) ? recent.at : undefined;
      const openIsNewer =
        open !== undefined &&
        (varysAt === undefined ||
          open.lastActive >= varysAt ||
          (passedToOpen.get(project.folder.trimEnd()) ?? -1) >= varysAt);
      if (sameChat && open !== undefined && openIsNewer) {
        const passed = await app.switchboard.tellAgent(open, request);
        if (passed.result === "sent") {
          passedToOpen.set(project.folder.trimEnd(), now());
          app.log(`Claude passed it to ${open.name}, the user's open chat in ${project.folder}`);
          return `Passed to ${open.name}, the chat the user has open in ${project.name}: they can see it there. Its answer is said when it comes; tell the user in a few words.`;
        }
      }

      // The project task Varys was just running for the user there goes on, in the same chat.
      if (sameChat && varysAt !== undefined) {
        app.log(`Claude handed it back to ${project.name}, in Varys's own chat there`);
        answerLater(app, project, task(request, { folder: project.folder, fresh: false, title }));
        const also =
          open === undefined
            ? ""
            : ` The user also has ${open.name} open there; if they meant that chat, pass it on with the varys tell tool instead.`;
        return `Passed to ${project.name}, in Varys's own background chat for the work the user was just doing there through Varys. It is not a chat the user has open on screen, so don't call it their session.${also} Its answer is said when it comes; tell the user in a few words.`;
      }

      // Not open: the user's latest chat there goes on, so the answer is in that same thread.
      const saved = sameChat ? ((await parts.savedSessions?.(project.folder)) ?? []) : [];
      const resume = saved.find((id) => !ours.has(id));
      app.log(
        resume === undefined
          ? `Claude handed it to ${project.name}, in ${project.folder}`
          : `Claude handed it to ${project.name}, continuing the user's chat ${resume}`,
      );
      answerLater(
        app,
        project,
        task(request, {
          folder: project.folder,
          // A task of its own gets a new chat; "the same chat" goes on in one.
          fresh: !sameChat,
          title,
          ...defined({ resume }),
        }),
      );
      return resume === undefined
        ? `Started a new background chat in ${project.name}. The user doesn't have it open on screen. Its answer is said when it comes; tell the user in a few words where it went.`
        : `Added to the user's latest chat in ${project.name}, run in the background: they see it there when they open that chat again. Its answer is said when it comes; tell the user in a few words where it went.`;
    },
  };
}
