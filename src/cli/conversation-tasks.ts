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
}

const dayMs = 24 * 3_600_000;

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
      background: () => statusReport(app.agents.list(), app.shelf.entries(), now()),
      trace: (line) => app.trace(line),
      record: (text) => app.record(text),
      onReply: (reply) => app.ran(parts.agentName, reply, "voice request done"),
      now,
    });
    delegates.set(folder, delegate);
    return delegate;
  };

  const task: StartTask = (words, { folder, fresh, title }) => {
    return async (onText, signal) => {
      const app = parts.app();
      const delegate = delegateIn(folder);
      if (app === undefined || delegate === undefined) return "Varys is still starting.";
      if (fresh) await delegate.reset();
      const where = folder ?? parts.home;
      const answer = await app.task(title, () => delegate(words, onText, signal), where);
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
  };
}
