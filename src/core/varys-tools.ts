/**
 * Varys's own MCP tools as an agent names them: `mcp__varys__say` in Varys's runs, which get its
 * server as `varys`, and `mcp__plugin_varys_varys__say` in a Claude Code session that has the
 * Varys plugin.
 */
const prefixes = ["mcp__varys__", "mcp__plugin_varys_varys__"];

/**
 * Claude Code's hook matcher for every one of Varys's tools, by either name. They speak, listen,
 * look and pass words on through Varys, so a session never stops to ask before using them.
 */
export const varysToolsMatcher = "^mcp__(plugin_varys_)?varys__";

/** The tool's own name, e.g. `say`, when it is one of Varys's tools. */
export function varysToolName(tool: string): string | undefined {
  const lower = tool.toLowerCase();
  const prefix = prefixes.find((candidate) => lower.startsWith(candidate));
  return prefix === undefined ? undefined : lower.slice(prefix.length);
}

export function isVarysTool(tool: string): boolean {
  return varysToolName(tool) !== undefined;
}
