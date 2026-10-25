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
  statusReport,
  stoppedReply,
} from "./conversation-router.js";
import type { LiveVoiceParts } from "./live-voice.js";
import type { Projects } from "./projects.js";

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
  now?: () => number;
}

/** Claude's side of conversations: where the words go and the tasks they start. */
export interface ConversationTasks {
  route: LiveVoiceParts["route"];
  /** The conversation's own task, in Varys's folder. */
  delegate(): VoiceDelegate | undefined;
  /** A conversation closed. */
  ended(): void;
  /** Forgets every task's context, for "start fresh". */
  reset(): Promise<void>;
  /**
   * Claude, in the general folder, found the request is about a project: it runs there, and its
   * answer is said when it comes. Resolves with what Claude tells the user meanwhile.
   */
  handOff(project: string, request: string): Promise<string>;
}

/** The projects, for the general task's background: where to hand a request on. */
export function projectsNote(projects: readonly { name: string; about?: string }[]): string {
  if (projects.length === 0) return "";
  const listed = projects
    .slice(0, 30)
    .map((project) => `${project.name}${project.about === undefined ? "" : ` (${project.about})`}`)
    .join("; ");
  return `The user's projects, each with its own folder: ${listed}. If the request is about one of them (its code, a PR, its files, or work on it), don't do it here: hand it on with the varys handoff tool, then say in a few words where it went. To pass something on to a session that is open (listed above), use the varys tell tool.`;
}

const dayMs = 24 * 3_600_000;

/** The harness a task's session can be reopened with. */
function harnessOf(agentName: string): { harness: "claude-code" | "codex" } | undefined {
  return agentName === "claude-code" || agentName === "codex" ? { harness: agentName } : undefined;
}

export function createConversationTasks(parts: ConversationTasksParts): ConversationTasks {
  const now = parts.now ?? Date.now;
  const delegates = new Map<string, VoiceDelegate>();
  let router: Router | undefined;

  const delegateIn = (folder = parts.home): VoiceDelegate | undefined => {
    const app = parts.app();
    if (app === undefined) return undefined;
    const known = delegates.get(folder);
    if (known !== undefined) return known;
    const agent = parts.agentIn(folder);
    if (agent === undefined) return undefined;
    const delegate = createDelegate({
      agent,
      tools: parts.tools,
      // Varys says the answer as it is written, and records it then.
      recent: { ...app.recent, recordSpoken: () => {} },
      profile: parts.profile,
      background: () => {
        const status = statusReport(app.agents.list(), app.shelf.entries(), now());
        // Only the general task hands requests on; a project's task stays in its folder.
        const note = folder === parts.home ? projectsNote(parts.projects?.list() ?? []) : "";
        return note === "" ? status : `${status}\n\n${note}`;
      },
      trace: (line) => app.trace(line),
      record: (text) => app.record(text),
      onReply: (reply) => app.ran(parts.agentName, reply, "voice request done", folder),
      now,
    });
    delegates.set(folder, delegate);
    return delegate;
  };

  const task: StartTask = (words, { folder, fresh, title }) => {
    return async (onText, signal) => {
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
      const where = folder ?? parts.home;
      const sessionId = delegate.sessionId;
      const answer = await app.task(
        title,
        () => delegate(words, onText, signal),
        where,
        () => {
          // A fresh task has no session until the agent answers; a follow-up has its own.
          const id = sessionId();
          return {
            ...(id === undefined ? {} : { sessionId: id }),
            ...(harnessOf(parts.agentName) ?? {}),
          };
        },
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
        task,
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
    ended() {
      router?.conversationEnded();
    },
    async reset() {
      await Promise.all([...delegates.values()].map((delegate) => delegate.reset()));
    },

    async handOff(name, request) {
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
      app.log(`Claude handed it to ${project.name}, in ${project.folder}`);
      router?.follow(project.folder);
      // A request handed on soon after another there continues that session.
      const run = task(request, { folder: project.folder, fresh: false, title: request });
      void run(() => {}, new AbortController().signal)
        .then((answer) =>
          answer === "" ? undefined : app.speak(`${project.name} says: ${answer}`),
        )
        .catch((error: unknown) =>
          app.log(`${project.name} failed: ${error instanceof Error ? error.message : error}`),
        );
      return `Started in ${project.name}. Its answer is said when it comes; tell the user in a few words where it went.`;
    },
  };
}
