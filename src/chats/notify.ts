import { basename } from "node:path";
import type { AgentKind } from "../agents/kind.js";
import { agentLabel, builtInAgents } from "../agents/kinds.js";
import { isRecord } from "../core/unknown.js";
import type { AgentState, Needs } from "./agent-registry.js";

// Reads the hook payloads agents send `varys notify` (Claude Code's and Codex's as they come,
// Gemini CLI's and Cursor's translated into the same terms): what a session is doing now, for the
// list of sessions, and the short sentence to say when it needs the user. Fixed templates, never a
// model, so a hook stays fast and free.

const maxSentence = 200;

function field(payload: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
  }
  return undefined;
}

function plain(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_`#>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function firstSentence(text: string): string {
  const flat = plain(text);
  const sentence = /^.*?[.!?](?=\s|$)/.exec(flat)?.[0] ?? flat;
  return sentence.length > maxSentence ? `${sentence.slice(0, maxSentence - 1)}…` : sentence;
}

type Payload = Record<string, unknown>;

/**
 * Gemini CLI's hooks, by their event names: what each is in Claude Code's words. Its payloads
 * share Claude Code's `session_id`, `cwd` and `transcript_path`.
 */
const geminiEvents = new Map<string, (data: Payload) => Payload>([
  ["BeforeAgent", (data) => ({ ...data, hook_event_name: "UserPromptSubmit" })],
  [
    "AfterAgent",
    (data) => ({ ...data, hook_event_name: "Stop", last_assistant_message: data.prompt_response }),
  ],
]);

/**
 * Cursor's hooks, by their event names. A Cursor payload names its chat `conversation_id` and its
 * folders `workspace_roots`. A turn's text comes with `afterAgentResponse`, so `stop` only adds
 * a turn that was stopped or failed.
 */
const cursorEvents = new Map<string, (data: Payload) => Payload | undefined>([
  ["sessionStart", () => ({ hook_event_name: "SessionStart" })],
  ["beforeSubmitPrompt", (data) => ({ hook_event_name: "UserPromptSubmit", prompt: data.prompt })],
  [
    "afterAgentResponse",
    (data) => ({ hook_event_name: "Stop", last_assistant_message: data.text }),
  ],
  // A turn the user stopped just ends; one that failed is said.
  [
    "stop",
    (data) =>
      data.status === "completed"
        ? undefined
        : data.status === "aborted"
          ? { hook_event_name: "Stop" }
          : { hook_event_name: "StopFailure" },
  ],
  ["sessionEnd", (data) => ({ hook_event_name: "SessionEnd", reason: data.reason })],
]);

/**
 * An agent's hook payload in Claude Code's words, which the rest of this file reads. Claude
 * Code's and Codex's hooks already use them; Gemini CLI's and Cursor's are translated, so
 * `varys notify` can be their hook as it is. Anything else is passed on as it came.
 */
export function inClaudeCodeTerms(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null) return payload;
  const data = payload as Payload;
  const event = data.hook_event_name;
  if (typeof event !== "string") return payload;
  const gemini = geminiEvents.get(event);
  if (gemini !== undefined) return gemini(data);
  if (event === "Notification" && data.notification_type === "ToolPermission") {
    // Gemini CLI asks to run a tool.
    return { ...data, notification_type: "permission_prompt" };
  }
  const cursor = cursorEvents.get(event);
  if (cursor === undefined) return payload;
  const translated = cursor(data);
  if (translated === undefined) return undefined;
  const roots = data.workspace_roots;
  const folder = Array.isArray(roots) && typeof roots[0] === "string" ? roots[0] : undefined;
  const session = data.conversation_id ?? data.session_id;
  return {
    ...translated,
    session_id: session,
    cwd: folder,
    transcript_path: data.transcript_path,
  };
}

/**
 * Turns an agent's hook payload into a short sentence to speak. Uses a fixed
 * template rather than a model, so a hook stays fast and free. Returns undefined for payloads
 * that shouldn't be announced.
 */
export function notificationMessage(
  source: string,
  payload: unknown,
  kinds: readonly AgentKind[] = builtInAgents,
): string | undefined {
  if (!isRecord(payload)) return undefined;
  const data = payload;
  const agent = agentLabel(source, kinds);
  const cwd = field(data, "cwd");
  const where = cwd === undefined ? "" : ` in ${basename(cwd)}`;
  const event = field(data, "hook_event_name", "type");
  const reply = field(data, "last_assistant_message", "last-assistant-message");

  switch (event) {
    case "Stop":
    case "agent-turn-complete":
      return reply === undefined
        ? `${agent} finished${where}.`
        : `${agent} finished${where}: ${firstSentence(reply)}`;
    case "Notification": {
      const kind = field(data, "notification_type");
      if (kind === "idle_prompt") {
        return `${agent} finished${where} and is waiting for you.`;
      }
      if (kind === "permission_prompt" || kind === "elicitation_dialog") {
        return `${agent} needs your input${where}.`;
      }
      const message = field(data, "message");
      return message === undefined ? undefined : `${agent}${where}: ${firstSentence(message)}`;
    }
    case "PermissionRequest":
      return `${agent} needs your permission${where}.`;
    case "StopFailure": {
      const error = field(data, "error");
      if (error === "rate_limit") {
        return `${agent} stopped${where} because it hit a usage limit.`;
      }
      if (error === "authentication_failed") {
        return `${agent} stopped${where} because it isn't logged in.`;
      }
      return `${agent} stopped${where} because of an error.`;
    }
    default:
      return undefined;
  }
}

const maxReply = 800;

/**
 * A session's last message as words to say: no markdown, and at most a few sentences, cut at a
 * sentence end. Its answer to something the user told it is read aloud from this.
 */
export function spokenReply(text: string): string {
  const flat = plain(text);
  if (flat.length <= maxReply) return flat;
  const cut = flat.slice(0, maxReply);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return end > 0 ? cut.slice(0, end + 1) : `${cut.slice(0, maxReply - 1)}…`;
}

/** What a hook says about its session, for Varys's list of sessions. */
export type HookStatus =
  | {
      end: false;
      /** The hook event, e.g. "Stop", so Varys can say "finished" only when a turn ends. */
      event: string;
      sessionId?: string;
      folder?: string;
      state: Exclude<AgentState, "ended">;
      /** One line on what it's doing or said last. */
      note?: string;
      /** While it needs the user: what for. */
      needs?: Needs;
      /** It stopped on an error. */
      failed?: true;
      task?: string;
      /** At the end of a turn: its last message, to say when it answers the user. */
      reply?: string;
      /** The session's transcript, where its title in the agent's list of chats is kept. */
      transcript?: string;
      /**
       * At the end of a turn: whether the agent's Stop hook can hand it back (Claude Code's
       * `stop_hook_active` says so), and whether this turn went on because one did.
       */
      stopHook?: { active: boolean };
    }
  | { end: true; event: string; sessionId?: string; folder?: string };

/** Claude Code events that only update the list, rather than being said out loud. */
export const quietEvents = new Set(["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"]);

/** Turns a hook payload into a status update for its session; undefined for other events. */
export function parseHookStatus(payload: unknown): HookStatus | undefined {
  if (!isRecord(payload)) return undefined;
  const data = payload;
  const sessionId = field(data, "session_id", "thread-id");
  const folder = field(data, "cwd");
  const event = field(data, "hook_event_name", "type");
  if (event === undefined) return undefined;
  const origin = {
    event,
    sessionId,
    folder,
  };
  const note = (text: string | undefined) =>
    text === undefined || firstSentence(text) === "" ? {} : { note: firstSentence(text) };
  const transcript = field(data, "transcript_path");
  const going = {
    end: false as const,
    ...origin,
    transcript,
  };

  switch (event) {
    case "SessionStart":
      return { ...going, state: "idle" };
    case "UserPromptSubmit": {
      const prompt = field(data, "prompt");
      return {
        ...going,
        state: "working",
        ...note(prompt),
        ...(prompt === undefined ? {} : { task: prompt.slice(0, 4000) }),
      };
    }
    case "Stop":
    case "agent-turn-complete": {
      const last = field(data, "last_assistant_message", "last-assistant-message");
      const reply = last === undefined ? "" : spokenReply(last);
      const active = data.stop_hook_active;
      return {
        ...going,
        state: "waiting",
        ...note(last),
        ...(reply === "" ? {} : { reply }),
        ...(typeof active === "boolean" ? { stopHook: { active } } : {}),
      };
    }
    case "Notification": {
      const kind = field(data, "notification_type");
      if (kind === "idle_prompt") return { ...going, state: "idle" };
      if (kind === "permission_prompt") {
        return {
          ...going,
          state: "approval",
          needs: "permission",
          ...note(field(data, "message")),
        };
      }
      return { ...going, state: "waiting", ...note(field(data, "message")) };
    }
    case "PermissionRequest":
      return { ...going, state: "approval", needs: "permission" };
    case "StopFailure":
      return { ...going, state: "waiting", failed: true };
    case "SessionEnd":
      // After /clear the session goes on in the same process, under a new id.
      return field(data, "reason") === "clear" ? undefined : { end: true, ...origin };
    default:
      return undefined;
  }
}
