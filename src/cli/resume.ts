import { findAgentKind } from "../agents/kinds.js";
import { shellQuote } from "../agents/process.js";

/**
 * The command that reopens an agent session in a terminal, e.g.
 * `cd '~/Varys General' && claude --resume 1234`. Undefined for an agent it doesn't know, or
 * one that can't reopen a session.
 */
export function resumeCommand(
  agent: string,
  sessionId: string,
  folder?: string,
): string | undefined {
  const resume = findAgentKind(agent)?.resumeCommand?.(sessionId);
  if (resume === undefined) return undefined;
  return folder === undefined ? resume : `cd ${shellQuote(folder)} && ${resume}`;
}
