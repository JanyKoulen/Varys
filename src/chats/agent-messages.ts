import type { AgentKind } from "../agents/kind.js";
import { agentLabel, builtInAgents, loginAdvice } from "../agents/kinds.js";
import type { AgentReply } from "../core/providers.js";

/** One plain line for the log and console when a run didn't produce a reply. */
export function failureMessage(
  reply: AgentReply,
  agent: string,
  kinds: readonly AgentKind[] = builtInAgents,
): string {
  const label = agentLabel(agent, kinds);
  switch (reply.error) {
    case "auth":
      return loginAdvice(agent, kinds);
    case "rate_limit":
      return `${label} has hit its usage limit; try again later`;
    case "timeout":
      return `${label} took longer than the routine's timeout and was stopped`;
    case "unavailable":
      return reply.detail ?? `${label} isn't installed or can't be found`;
    case "offline":
      return `${label} couldn't reach the internet`;
    case "denied":
      return `the routine asks for tools ${label} can't be limited to${reply.detail ? ` (${reply.detail})` : ""}`;
    case "run_limit":
      return "too many runs Varys started by itself this hour (agent.maxUnaskedRunsPerHour in config.json)";
    case "busy":
      return "skipped because newer requests were waiting";
    case "cancelled":
      return "cancelled";
    default:
      return `${label} failed${reply.detail ? `: ${reply.detail}` : ""}`;
  }
}
