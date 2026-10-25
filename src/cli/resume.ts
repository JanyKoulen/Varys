/** Quotes a path for a POSIX shell, unless it needs no quoting. */
function shellQuote(text: string): string {
  return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

/**
 * The command that reopens an agent session in a terminal, e.g.
 * `cd '~/Varys General' && claude --resume 1234`. Undefined for an agent it doesn't know.
 */
export function resumeCommand(
  agent: string,
  sessionId: string,
  folder?: string,
): string | undefined {
  const resume =
    agent === "claude-code"
      ? `claude --resume ${shellQuote(sessionId)}`
      : agent === "codex"
        ? `codex resume ${shellQuote(sessionId)}`
        : undefined;
  if (resume === undefined) return undefined;
  return folder === undefined ? resume : `cd ${shellQuote(folder)} && ${resume}`;
}
