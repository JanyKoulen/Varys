import type { AgentReply } from "./providers.js";

/** A title with a long text under it, indented, so it reads as one entry in the trace. */
export function traceBlock(title: string, text: string): string {
  const body = text.trim().split(/\r?\n/);
  return [title, ...body.map((line) => `    ${line}`)].join("\n");
}

/** The agent's whole answer, for the trace. */
export function answerBlock(who: string, reply: AgentReply, startedAt: number, at: number): string {
  const seconds = ((at - startedAt) / 1000).toFixed(1);
  // ok false with no error is the agent choosing to say nothing, e.g. the quiet last turn.
  const outcome = reply.ok
    ? "answered"
    : reply.error === undefined
      ? "kept quiet"
      : `failed (${reply.error})`;
  const body = [reply.spoken === "" ? "(nothing to say)" : reply.spoken];
  if (reply.detail !== undefined && reply.detail !== "") body.push(`detail: ${reply.detail}`);
  if (reply.sessionId !== undefined) body.push(`session: ${reply.sessionId}`);
  return traceBlock(`${who} ${outcome} after ${seconds}s`, body.join("\n"));
}
