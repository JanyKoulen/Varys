import type { AgentReply } from "../core/providers.js";

export function agentLabel(name: string): string {
  return name === "claude-code" ? "Claude Code" : name === "codex" ? "Codex" : name;
}

/** What the user has to do when an agent's login has expired or is missing. */
export function loginAdvice(agent: string): string {
  return agent === "codex"
    ? "Codex needs you to log in again: run `codex login`"
    : agent === "claude-code"
      ? "Claude Code needs you to log in again: run `claude` and type /login"
      : `${agentLabel(agent)} needs you to log in again`;
}

/** One plain line for the log and console when a run didn't produce a reply. */
export function failureMessage(reply: AgentReply, agent: string): string {
  const label = agentLabel(agent);
  switch (reply.error) {
    case "auth":
      return loginAdvice(agent);
    case "rate_limit":
      return `${label} has hit its usage limit; try again later`;
    case "timeout":
      return `${label} took longer than the routine's timeout and was stopped`;
    case "unavailable":
      return reply.detail ?? `${label} isn't installed or can't be found`;
    case "denied":
      return `the routine asks for tools ${label} can't be limited to${reply.detail ? ` (${reply.detail})` : ""}`;
    case "daily_limit":
      return "today's limit of agent runs is reached (agent.maxRunsPerDay in config.json)";
    case "busy":
      return "skipped because newer requests were waiting";
    case "cancelled":
      return "cancelled";
    default:
      return `${label} failed${reply.detail ? `: ${reply.detail}` : ""}`;
  }
}
