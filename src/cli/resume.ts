import { findAgentKind } from "../agents/kinds.js";
import { shellQuote } from "../agents/process.js";

/**
 * The command that reopens an agent session in a terminal, e.g.
 * `cd '~/Varys General' && claude --resume 1234`. `fork` opens a copy instead, where the agent
 * can, so what is typed there leaves the session itself alone. Undefined for an agent it
 * doesn't know, or one that can't reopen a session.
 */
export function resumeCommand(
  agent: string,
  sessionId: string,
  folder?: string,
  options: { fork?: boolean } = {},
): string | undefined {
  const kind = findAgentKind(agent);
  const resume =
    (options.fork === true ? kind?.forkCommand?.(sessionId) : undefined) ??
    kind?.resumeCommand?.(sessionId);
  if (resume === undefined) return undefined;
  return folder === undefined ? resume : `cd ${shellQuote(folder)} && ${resume}`;
}
