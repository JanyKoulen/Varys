import { askFirstRules } from "./claude-args.js";

// The ask-first rules (claude-args.ts) read for agents other than Claude Code, which has no such
// rules of its own: Codex's runs ask out loud before the same steps through a PreToolUse hook.
// The rules keep Claude Code's syntax, `Tool(command pattern)` or a tool name pattern, with `*`
// for anything, so both agents ask before exactly the same steps.

/** A rule split into the tool pattern and, for a shell rule, the command pattern. */
function parseRule(rule: string): { tool: string; command?: string } {
  const shell = /^(\w+)\((.*)\)$/.exec(rule);
  return shell === null ? { tool: rule } : { tool: shell[1] ?? "", command: shell[2] ?? "" };
}

const escapeRegex = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

/** A rule's pattern as a regular expression's source, `*` for anything. */
function patternSource(pattern: string): string {
  return pattern.split("*").map(escapeRegex).join(".*");
}

/**
 * Whether a command matches a shell rule's pattern. As in Claude Code, "rm *" covers "rm -rf x"
 * and plain "rm", not "rmdir"; PowerShell's names are matched in any case, as PowerShell does.
 */
function commandMatches(command: string, pattern: string, anyCase: boolean): boolean {
  const source = pattern.endsWith(" *")
    ? `${patternSource(pattern.slice(0, -2))}(?:\\s.*)?`
    : patternSource(pattern);
  return new RegExp(`^${source}$`, anyCase ? "is" : "s").test(command);
}

/** The commands a shell line runs, one after another or in a pipe, each checked on its own. */
function commandsIn(line: string): string[] {
  return line
    .split(/&&|\|\||[;|\n]/)
    .map((part) => part.trim().replace(/^[({]\s*/, ""))
    .filter((part) => part !== "");
}

/**
 * The ask-first rule a step matches, if any: a shell command (Codex calls its shell `Bash`, on
 * every platform) by the Bash and PowerShell rules, an MCP tool by its name.
 */
export function askFirstRule(
  toolName: string,
  input: Record<string, unknown>,
  rules: readonly string[] = askFirstRules,
): string | undefined {
  return rules.find((rule) => {
    const { tool, command } = parseRule(rule);
    if (command === undefined) return new RegExp(`^${patternSource(tool)}$`).test(toolName);
    if (toolName !== "Bash" || typeof input.command !== "string") return false;
    const anyCase = tool === "PowerShell";
    return commandsIn(input.command).some((part) => commandMatches(part, command, anyCase));
  });
}

/**
 * A hook matcher, as a regular expression, for every tool an ask-first rule may cover: the shell,
 * and the MCP tools the rules name. The hook then checks each call by {@link askFirstRule}.
 */
export function askFirstMatcher(rules: readonly string[] = askFirstRules): string {
  const tools = rules.map((rule) => {
    const { tool, command } = parseRule(rule);
    return command === undefined ? patternSource(tool) : "Bash";
  });
  return `^(?:${[...new Set(tools)].join("|")})$`;
}
