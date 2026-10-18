import { basename } from "node:path";

const agentNames: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };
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

function firstSentence(text: string): string {
  const flat = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const sentence = /^.*?[.!?](?=\s|$)/.exec(flat)?.[0] ?? flat;
  return sentence.length > maxSentence ? `${sentence.slice(0, maxSentence - 1)}…` : sentence;
}

/**
 * Turns a Claude Code or Codex hook payload into a short sentence to speak. Uses a fixed
 * template rather than a model, so a hook stays fast and free. Returns undefined for payloads
 * that shouldn't be announced.
 */
export function notificationMessage(source: string, payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) {
    return undefined;
  }
  const data = payload as Record<string, unknown>;
  const agent = agentNames[source] ?? source;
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
