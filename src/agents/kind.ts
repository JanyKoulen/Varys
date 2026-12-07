import type { z } from "zod";
import type { Agent } from "../core/providers.js";
import type { InboxResult } from "./session-inbox.js";

// The one contract between Varys and an agent such as Claude Code. Everything Varys knows about
// a particular agent sits behind it, in that agent's adapter, so the rest of Varys works with
// any agent that fits it.

/** The settings an agent has in config.json, e.g. `agent.claudeCode`. Every agent may set a model. */
export interface AgentSettings {
  model?: string;
  [setting: string]: unknown;
}

/** What an agent needs to run in a folder. */
export interface AgentSetup {
  /** The agent's working folder. */
  cwd: string;
  /** How to run this copy of Varys, e.g. `[node, /path/main.js]`: for its MCP server and hooks. */
  cli: readonly string[];
  /** Its settings from config.json, already checked against its schema. */
  settings: AgentSettings;
  /**
   * The language the user speaks with Varys, by name, such as "Swedish" (`voice.language`):
   * spoken answers are written in it. Unset, Varys speaks English.
   */
  language?: string;
}

/** Which parts of the contract an agent supports. */
export interface AgentAbilities {
  /** Continues an earlier run from its session id, so a follow-up keeps its context. */
  resume: boolean;
  /** Keeps one process open between turns, so follow-ups start at once. */
  session: boolean;
  /** Takes the user's words in a session the user opened themselves: see `inboxIn` and `deliver`. */
  deliver: boolean;
}

/**
 * One of an agent's sessions that is open on the computer, as the agent's own list of sessions
 * shows it.
 */
export interface OpenSession {
  /** Its session id, the one its hooks report. */
  sessionId: string;
  folder?: string;
  /** The name the agent shows for it, e.g. "auth refactor". */
  name?: string;
  /**
   * Working, needing the user (a question or an approval), done and waiting for the user's next
   * request, or idle.
   */
  state: "working" | "approval" | "waiting" | "idle";
  /** What it waits on, in a few words, e.g. "Needs your permission." */
  note?: string;
  /** Needing the user because it asked them a question, rather than for a permission. */
  asks?: boolean;
  /** Its process, when it has one on this computer. */
  pid?: number;
}

/**
 * An agent whose sessions the user opens: they use Varys's tools, tell Varys about themselves
 * from their hooks, and may take the user's words. Every agent Varys starts is one; some, such
 * as Gemini CLI, are only this.
 */
export interface SessionAgent {
  /** Its id in config.json, in hook reports and in saved sessions, e.g. "claude-code". */
  readonly id: string;
  /** Its full name, e.g. "Claude Code". */
  readonly label: string;
  /** What one of its sessions is called aloud when its folder says nothing, e.g. "Claude". */
  readonly shortLabel: string;
  /** Whether its sessions take the user's words: see `inboxIn` and `deliver`. */
  readonly can: Pick<AgentAbilities, "deliver">;
  /**
   * Where a hook running inside one of its sessions can deliver messages to that session: read
   * from the hook's environment, e.g. Claude Code's socket, or the session id the hook reported,
   * e.g. a Codex thread.
   */
  inboxIn?(env: NodeJS.ProcessEnv, sessionId?: string): string | undefined;
  /** Delivers words to an open session, through the inbox `inboxIn` found. Never throws. */
  deliver?(inbox: string, text: string): Promise<InboxResult>;
  /** What one of its sessions needs before it takes messages, e.g. "Claude Code 2.1.224 or later". */
  readonly deliverNeeds?: string;
  /**
   * What its sessions are told with the user's words, beyond what every session is told: how its
   * own rules treat such a message. One or two sentences.
   */
  readonly messageNote?: string;
  /**
   * Whether a running process, by its command line, is this agent: a hook or Varys's MCP server
   * walks up its parent processes to find the session it runs in.
   */
  isProcess?(command: string): boolean;
  /**
   * Its sessions open on the computer now, from the agent's own supported list of them, so Varys
   * knows the ones whose hooks haven't reported, e.g. opened before Varys started. Only reads:
   * never starts, resumes or changes a session. Undefined when it can't tell, e.g. the agent
   * isn't installed or is too old for the list, or `signal` stopped it. Never throws.
   */
  openSessions?(signal?: AbortSignal): Promise<OpenSession[] | undefined>;
}

/** One kind of agent Varys works with: it starts runs, as well as the user's own sessions. */
export interface AgentKind extends SessionAgent {
  /** What it supports beyond starting a run, which every agent does. */
  readonly can: AgentAbilities;
  /** What the user does when its login has expired or is missing. */
  readonly loginAdvice: string;
  /** Its section in config.json's `agent`, e.g. "claudeCode", and what may go in it. */
  readonly settings?: { key: string; schema: z.ZodType<AgentSettings> };
  /** The agent that works in a folder: it starts runs, and continues them when it can resume. */
  create(setup: AgentSetup): Agent;
  /**
   * The command that reopens one of its sessions in a terminal; without a session id, the
   * latest one in the folder. Undefined when it has no such command.
   */
  resumeCommand?(sessionId?: string): string | undefined;
  /**
   * The command that opens a copy of one of its sessions in a terminal, so what is typed there
   * leaves the session itself alone. Undefined when it has no such command.
   */
  forkCommand?(sessionId: string): string | undefined;
  /**
   * The command that starts a new session of it in a terminal, given instructions for the
   * session and the user's first message.
   */
  newSessionCommand?(instructions: string, message: string): string;
}
