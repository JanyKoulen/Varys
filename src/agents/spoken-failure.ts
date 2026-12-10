import type { AgentError } from "../core/providers.js";
import { agentLabel, loginAdvice } from "./kinds.js";

/**
 * A short spoken line for a failed run, so the user isn't left wondering: one sentence, what
 * failed and what they can do about it, naming the `model` a service turned down. A cancelled
 * run says nothing: when the user asked for the stop, Varys already said "Okay, I stopped.",
 * and when they didn't, claiming it would be wrong.
 */
export function spokenFailure(
  error: AgentError | undefined,
  agentName: string,
  model?: string,
): string {
  const agent = agentLabel(agentName);
  switch (error) {
    case "timeout":
      return `Sorry, ${agent} took too long, so I stopped it; try asking for something smaller.`;
    case "auth":
      // The advice names a command, e.g. "run `claude` and type /login": said without the marks.
      return `Sorry, ${loginAdvice(agentName).replaceAll("`", "")}.`;
    case "rate_limit":
      return `Sorry, ${agent} has hit its usage limit; it works again once the limit resets.`;
    case "model":
      // Asking again, or asking what happened, would be turned down the same way.
      return `Sorry, ${agent} doesn't accept the model ${model ?? "it's set to use"}; pick another model in its settings.`;
    case "unavailable":
      return `Sorry, I couldn't reach ${agent}; varys doctor in a terminal shows why.`;
    case "offline":
      return `Sorry, ${agent} can't reach the internet right now; try again once this computer is back online.`;
    case "run_limit":
      return "I've held back things I start by myself, since too many started this hour; what you ask me still works.";
    case "busy":
      return "Sorry, I was too busy to get to that; please ask again.";
    case "denied":
      return "Sorry, that routine asks for tools this agent can't be limited to.";
    case "cancelled":
      return "";
    default:
      return `Sorry, something went wrong with ${agent}; ask me what just happened to hear more.`;
  }
}
