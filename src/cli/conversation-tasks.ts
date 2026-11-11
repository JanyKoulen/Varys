import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { Agent, ToolGrant } from "../core/providers.js";
import { createDelegate, type VoiceDelegate } from "../routines/runner.js";
import { type Places, useByVoice } from "../server/places.js";
import type { App } from "./app.js";
import {
  createRouter,
  type Router,
  type StartTask,
  sessionsNote,
  statusReport,
  stoppedReply,
  taskName,
} from "./conversation-router.js";
import type { LiveVoiceParts } from "./live-voice.js";
import { connectorName } from "./progress-talk.js";
import type { Projects } from "./projects.js";
import { spokenName } from "./switchboard.js";

export interface ConversationTasksParts {
  /** Undefined until the app has started. */
  app: () => App | undefined;
  /** The agent that runs in a folder: Varys's own, or a project's for a task started there. */
  agentIn: (folder: string) => Agent | undefined;
  /** Varys's own folder, where the conversation's task runs. */
  home: string;
  /** Which agent it is, e.g. "claude-code", for the timeline. */
  agentName: string;
  /** What voice requests may use: the user's own agent settings by default. */
  tools: ToolGrant[];
  /** Varys's profile of the user, which every new task gets. */
  profile: () => Promise<string>;
  places: Pick<Places, "choose">;
  /** Project folders the user's places name, where a task may start too. */
  placeFolders: () => string[];
  /** The user's projects, so requests about one run in its folder. */
  projects?: Pick<Projects, "list" | "named">;
  /** Claude Code sessions saved for a folder, newest first: the user's chats there. */
  savedSessions?: (folder: string) => Promise<string[]>;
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
  /** Forgets every task's context, for "start fresh". */
  reset(): Promise<void>;
  /**
   * Claude, in the general folder, found the request is about a project: it runs there, and its
   * answer is said when it comes. Resolves with what Claude tells the user meanwhile.
   */
  handOff(project: string, request: string, sameChat?: boolean): Promise<string>;
}

/** The projects, for the general task's background: where to hand a request on. */
export function projectsNote(projects: readonly { name: string; about?: string }[]): string {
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

/** What a tool call says the task is doing, e.g. "using Gmail", for "how's it going?". */
export function toolActivity(tool: string): string {
  if (tool.startsWith("mcp__claude-in-chrome__")) return "using the browser";
  if (tool === "mcp__varys__look" || tool === "mcp__varys__now") return "looking around";
  if (tool.startsWith("mcp__varys__")) return "talking to you";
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

/** The harness a task's session can be reopened with. */
function harnessOf(agentName: string): { harness: "claude-code" | "codex" } | undefined {
  return agentName === "claude-code" || agentName === "codex" ? { harness: agentName } : undefined;
}

export function createConversationTasks(parts: ConversationTasksParts): ConversationTasks {
  const now = parts.now ?? Date.now;
  const delegates = new Map<string, VoiceDelegate>();
  let router: Router | undefined;
  /** When a request handed on to a project last went into the chat the user has open there. */
  const passedToOpen = new Map<string, number>();

  const delegateIn = (folder = parts.home): VoiceDelegate | undefined => {
    const app = parts.app();
    if (app === undefined) return undefined;
    const known = delegates.get(folder);
    if (known !== undefined) return known;
    const agent = parts.agentIn(folder);
    if (agent === undefined) return undefined;
    /** The user's open sessions as this task was last told them. */
    let toldSessions: string | undefined;
    const delegate = createDelegate({
      agent,
      tools: parts.tools,
      // Varys says the answer as it is written, and records it then.
      recent: { ...app.recent, recordSpoken: () => {} },
      profile: parts.profile,
      background: (followUp) => {
        const sessions = sessionsNote(app.agents.list());
        if (followUp) {
          // Earlier turns already have the rest. A session the user opened, or one that finished,
          // since then is news: without it Claude can't pass words to it or say what it answered.
          if (sessions === toldSessions) return "";
          toldSessions = sessions;
          if (sessions === "") return "The user has no open agent sessions now.";
          const how =
            folder === parts.home
              ? " To pass something on to one of them, use the varys tell tool, or handoff with same_chat for a project's chat."
              : "";
          return `The user's open agent sessions now: ${sessions}${how}`;
        }
        toldSessions = sessions;
        const status = statusReport(app.agents.list(), app.shelf.entries(), now());
        // Only the general task hands requests on; a project's task stays in its folder.
        if (folder !== parts.home) return status;
        const projects = parts.projects?.list() ?? [];
        const notes = [status, projectsNote(projects)];
        const recent = router?.recentProject();
        if (recent !== undefined) {
          const name =
            projects.find((project) => project.folder === recent.folder)?.name ??
            basename(recent.folder);
          notes.push(recentProjectNote(name, recent.words, (now() - recent.at) / 60_000));
        }
        return notes.filter((note) => note !== "").join("\n\n");
      },
      trace: (line) => app.trace(line),
      record: (text) => app.record(text),
      onReply: (reply) => app.ran(parts.agentName, reply, "voice request done", folder),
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

  const task: StartTask = (words, { folder, fresh, title, resume }) => {
    return async (onText, signal, onTool) => {
      const app = parts.app();
      // A project's folder may have moved or been renamed since it was listed.
      const project = parts.projects?.list().find((each) => each.folder === folder);
      if (project !== undefined && !existsSync(project.folder)) {
        app?.log(`can't run it in ${project.folder}: that folder isn't there`);
        return `I can't find the folder for ${project.name}. Check its line in projects.md.`;
      }
      const delegate = delegateIn(folder);
      if (app === undefined || delegate === undefined) return "Varys is still starting.";
      if (fresh) await delegate.reset();
      if (resume !== undefined) await delegate.continueFrom(resume);
      const where = folder ?? parts.home;
      const sessionId = delegate.sessionId;
      // Shown in the view: whether the words went into a chat that was already going.
      const chat =
        resume !== undefined ? "your chat" : sessionId() === undefined ? "new chat" : "same chat";
      const answer = await app.task(
        title,
        (note) =>
          delegate(words, onText, signal, (tool, input) => {
            note(toolActivity(tool));
            onTool?.(tool, input);
          }),
        where,
        () => {
          // A fresh task has no session until the agent answers; a follow-up has its own.
          const id = sessionId();
          return {
            ...(id === undefined ? {} : { sessionId: id }),
            ...(resume !== undefined && id === resume ? { userChat: true } : {}),
            ...(harnessOf(parts.agentName) ?? {}),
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
        sessions: () => app.agents.list(),
        shelf: () => app.shelf.entries(),
        folders: () => {
          const used = app.agents.active(dayMs).flatMap((agent) => agent.folder ?? []);
          return [...new Set([...used, ...parts.placeFolders()])].filter(
            (folder) => folder !== parts.home,
          );
        },
        home: parts.home,
        task,
        // Words said while Claude works join its request, in whichever folder it runs.
        steer: (words) => [...delegates.values()].some((delegate) => delegate.steer(words)),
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
    async reset() {
      await Promise.all([...delegates.values()].map((delegate) => delegate.reset()));
    },

    async handOff(name, request, sameChat = false) {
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
      const same = (folder: string | undefined) =>
        folder !== undefined && folder.trimEnd() === project.folder.trimEnd();
      /** Sessions Varys started itself, which aren't the user's chats. */
      const ours = new Set(
        app.shelf
          .entries()
          .flatMap((entry) =>
            entry.sessionId === undefined || entry.userChat === true ? [] : [entry.sessionId],
          ),
      );
      // A chat the user has open there (Claude Code, which takes messages), most recent first.
      const open = app.agents
        .list()
        .filter(
          (agent) =>
            same(agent.folder) &&
            agent.socket !== undefined &&
            agent.state !== "ended" &&
            (agent.sessionId === undefined || !ours.has(agent.sessionId)),
        )
        .sort((a, b) => b.lastActive - a.lastActive)[0];

      // "The same chat" is the one the user saw last: their open chat there, unless Varys's own
      // task there is newer. Their chat is newer when it did something after Varys's task, or
      // when the last request handed on went into it.
      const varysAt = recent !== undefined && same(recent.folder) ? recent.at : undefined;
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
        const run = task(request, {
          folder: project.folder,
          fresh: false,
          title: taskName(request),
        });
        void run(() => {}, new AbortController().signal)
          .then((answer) =>
            answer === "" ? undefined : app.speak(`${spokenName(project.name)} says: ${answer}`),
          )
          .catch((error: unknown) =>
            app.log(`${project.name} failed: ${error instanceof Error ? error.message : error}`),
          );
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
      const run = task(request, {
        folder: project.folder,
        // A task of its own gets a new chat; "the same chat" goes on in one.
        fresh: !sameChat,
        title: taskName(request),
        ...(resume === undefined ? {} : { resume }),
      });
      void run(() => {}, new AbortController().signal)
        .then((answer) =>
          answer === "" ? undefined : app.speak(`${spokenName(project.name)} says: ${answer}`),
        )
        .catch((error: unknown) =>
          app.log(`${project.name} failed: ${error instanceof Error ? error.message : error}`),
        );
      return resume === undefined
        ? `Started a new background chat in ${project.name}. The user doesn't have it open on screen. Its answer is said when it comes; tell the user in a few words where it went.`
        : `Added to the user's latest chat in ${project.name}, run in the background: they see it there when they open that chat again. Its answer is said when it comes; tell the user in a few words where it went.`;
    },
  };
}
