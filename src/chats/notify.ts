import { basename } from "node:path";
import type { AgentKind } from "../agents/kind.js";
import { agentLabel, builtInAgents } from "../agents/kinds.js";
import type { AgentState } from "./agent-registry.js";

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
  if (typeof payload !== "object" || payload === null) {
    return undefined;
  }
  const data = payload as Record<string, unknown>;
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
      task?: string;
      /** At the end of a turn: its last message, to say when it answers the user. */
      reply?: string;
      /** The session's transcript, where its title in the agent's list of chats is kept. */
      transcript?: string;
    }
  | { end: true; event: string; sessionId?: string; folder?: string };

/** Claude Code events that only update the list, rather than being said out loud. */
export const quietEvents = new Set(["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"]);

/** Turns a hook payload into a status update for its session; undefined for other events. */
export function hookStatus(payload: unknown): HookStatus | undefined {
  if (typeof payload !== "object" || payload === null) {
    return undefined;
  }
  const data = payload as Record<string, unknown>;
  const sessionId = field(data, "session_id", "thread-id");
  const folder = field(data, "cwd");
  const event = field(data, "hook_event_name", "type");
  if (event === undefined) return undefined;
  const origin = {
    event,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(folder === undefined ? {} : { folder }),
  };
  const note = (text: string | undefined) =>
    text === undefined || firstSentence(text) === "" ? {} : { note: firstSentence(text) };
  const transcript = field(data, "transcript_path");
  const going = {
    end: false as const,
    ...origin,
    ...(transcript === undefined ? {} : { transcript }),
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
      return {
        ...going,
        state: "waiting",
        ...note(last),
        ...(reply === "" ? {} : { reply }),
      };
    }
    case "Notification": {
      const kind = field(data, "notification_type");
      if (kind === "idle_prompt") return { ...going, state: "idle" };
      if (kind === "permission_prompt") {
        return { ...going, state: "approval", ...note(field(data, "message")) };
      }
      return { ...going, state: "waiting", ...note(field(data, "message")) };
    }
    case "PermissionRequest":
      return { ...going, state: "approval", note: "Needs your permission." };
    case "StopFailure":
      return { ...going, state: "waiting", note: "Stopped because of an error." };
    case "SessionEnd":
      // After /clear the session goes on in the same process, under a new id.
      return field(data, "reason") === "clear" ? undefined : { end: true, ...origin };
    default:
      return undefined;
  }
}
