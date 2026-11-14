import { join } from "node:path";
import { hookQuote as quote } from "../agents/claude-code.js";
import { exists, writePrivateFile } from "../core/files.js";
import { errorMessage, isRecord, recordOrEmpty } from "../core/unknown.js";
import { toolTimeoutSeconds } from "./codex-config.js";
import { readJsonObject, withoutVarys } from "./hooks.js";

// Gemini CLI and Cursor: Varys doesn't start them, but the user's sessions in them get Varys
// as Claude Code's and Codex's do. Each gets the varys MCP server, for the tools, and hooks
// that call `varys notify`, so Varys lists their sessions and says when one finishes or needs
// the user (`inClaudeCodeTerms` in src/chats/notify.ts reads their payloads). Both read the
// varys skill from ~/.agents/skills, which setup fills.
//
// Each agent is set up only when its folder is in the user's home, and only in its own files:
// a settings file that isn't plain JSON is left alone and reported, never rewritten.

type Json = Record<string, unknown>;

export interface MoreAgentFiles {
  /** Gemini CLI's user settings, `~/.gemini/settings.json`: MCP servers and hooks. */
  geminiSettings: string;
  /** Cursor's user MCP servers, `~/.cursor/mcp.json`. */
  cursorMcp: string;
  /** Cursor's user hooks, `~/.cursor/hooks.json`. */
  cursorHooks: string;
}

export function moreAgentFiles(home: string): MoreAgentFiles {
  return {
    geminiSettings: join(home, ".gemini", "settings.json"),
    cursorMcp: join(home, ".cursor", "mcp.json"),
    cursorHooks: join(home, ".cursor", "hooks.json"),
  };
}

/** Whether the agent is installed for this user: it keeps its settings in this folder. */
export const moreAgentFolders = { "gemini-cli": ".gemini", cursor: ".cursor" } as const;
export type MoreAgent = keyof typeof moreAgentFolders;

/** The varys MCP server as both agents describe one: a command and its arguments. */
function mcpServer(cli: readonly string[], toolTimeout?: number): Json {
  const [command = "", ...args] = cli;
  return {
    command,
    args: [
      ...args,
      "mcp",
      ...(toolTimeout === undefined ? [] : ["--tool-timeout", String(toolTimeout)]),
    ],
  };
}

export function notifyCommand(cli: readonly string[], source: MoreAgent): string {
  return [...cli, "notify", "--source", source].map((part) => quote(part)).join(" ");
}

const isOurs = (source: MoreAgent) => (command: unknown) =>
  typeof command === "string" && command.includes(`notify --source ${source}`);

/**
 * Gemini CLI's hook events Varys hears, in its own names: a session starting and ending, a
 * prompt, a finished turn, and a tool waiting for the user's permission.
 */
const geminiEvents = ["SessionStart", "BeforeAgent", "AfterAgent", "Notification", "SessionEnd"];
/** Gemini CLI counts a hook's timeout in milliseconds; `varys notify` gives up after one second. */
const geminiHookTimeoutMs = 5000;

/**
 * Cursor's hook events Varys hears. Not `beforeSubmitPrompt`: Cursor holds the prompt back
 * unless that hook answers `continue`, and a prompt the user typed is no news to Varys.
 */
const cursorEvents = ["sessionStart", "afterAgentResponse", "stop", "sessionEnd"];
const cursorHookTimeoutSeconds = 5;

/** Gemini CLI's settings with Varys's server and hooks, or without them when `cli` is undefined. */
export function geminiSettingsWith(settings: Json, cli: readonly string[] | undefined): Json {
  const next: Json = { ...settings };
  const servers: Json = { ...recordOrEmpty(settings.mcpServers) };
  if (cli === undefined) delete servers.varys;
  // Gemini CLI waits ten minutes for a tool by default; a watch may take a little longer.
  else
    servers.varys = { ...mcpServer(cli, toolTimeoutSeconds), timeout: toolTimeoutSeconds * 1000 };
  if (Object.keys(servers).length === 0) delete next.mcpServers;
  else next.mcpServers = servers;

  const hooks: Json = { ...recordOrEmpty(settings.hooks) };
  for (const event of geminiEvents) {
    const kept = withoutVarys(hooks[event], isOurs("gemini-cli"));
    if (cli !== undefined) {
      kept.push({
        matcher: "*",
        hooks: [
          {
            name: "varys",
            type: "command",
            command: notifyCommand(cli, "gemini-cli"),
            timeout: geminiHookTimeoutMs,
          },
        ],
      });
    }
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (Object.keys(hooks).length === 0) delete next.hooks;
  else next.hooks = hooks;
  return next;
}

/** Cursor's mcp.json with Varys's server, or without it when `cli` is undefined. */
export function cursorMcpWith(file: Json, cli: readonly string[] | undefined): Json {
  const servers: Json = { ...recordOrEmpty(file.mcpServers) };
  if (cli === undefined) delete servers.varys;
  else servers.varys = mcpServer(cli);
  const next: Json = { ...file, mcpServers: servers };
  if (Object.keys(servers).length === 0 && file.mcpServers === undefined) delete next.mcpServers;
  return next;
}

/** Cursor's hooks.json with Varys's hooks, or without them when `cli` is undefined. */
export function cursorHooksWith(file: Json, cli: readonly string[] | undefined): Json {
  const hooks: Json = { ...recordOrEmpty(file.hooks) };
  const ours = isOurs("cursor");
  for (const event of cursorEvents) {
    // Cursor's entries are flat: one command each, not groups.
    const current = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
    const kept = current.filter((entry) => !(isRecord(entry) && ours(entry.command)));
    if (cli !== undefined) {
      kept.push({ command: notifyCommand(cli, "cursor"), timeout: cursorHookTimeoutSeconds });
    }
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (Object.keys(hooks).length === 0) {
    const next: Json = { ...file };
    delete next.hooks;
    return next;
  }
  return { version: 1, ...file, hooks };
}

/** Rewrites a JSON settings file through `change`; resolves with whether anything changed. */
async function updateJson(path: string, change: (file: Json) => Json): Promise<boolean> {
  const file = await readJsonObject(path);
  const next = change(file);
  if (JSON.stringify(next) === JSON.stringify(file)) return false;
  await writePrivateFile(path, `${JSON.stringify(next, null, 2)}\n`);
  return true;
}

export interface MoreAgentOptions {
  userHome: string;
  /** How to run this copy of Varys. Omit to take Varys out of these agents again. */
  cli?: readonly string[];
  say: (line: string) => void;
  /**
   * Cursor runs Claude Code's hooks from ~/.claude/settings.json as well as its own. While Varys's
   * hooks are there (Claude Code connected piece by piece), Cursor already reports its sessions,
   * so it gets no hooks of its own: each turn would be told twice.
   */
  cursorRunsClaudeHooks?: boolean;
}

/**
 * Connects Gemini CLI and Cursor to Varys where they are installed, or with no `cli` takes Varys
 * out again. Resolves with the agents connected and the number of problems.
 */
export async function connectMoreAgents(
  options: MoreAgentOptions,
): Promise<{ connected: MoreAgent[]; problems: number }> {
  const { userHome, cli, say } = options;
  const files = moreAgentFiles(userHome);
  const connected: MoreAgent[] = [];
  let problems = 0;
  const attempt = async (path: string, change: (file: Json) => Json): Promise<boolean> => {
    try {
      await updateJson(path, change);
      return true;
    } catch (error) {
      problems += 1;
      say(`Could not update ${path}, so left it as it was: ${errorMessage(error)}`);
      return false;
    }
  };

  if (await exists(join(userHome, moreAgentFolders["gemini-cli"]))) {
    if (await attempt(files.geminiSettings, (file) => geminiSettingsWith(file, cli))) {
      if (cli !== undefined) connected.push("gemini-cli");
      say(
        cli === undefined
          ? `Took Varys out of Gemini CLI's ${files.geminiSettings}.`
          : `Connected Gemini CLI: Varys's tools and hooks in ${files.geminiSettings}.`,
      );
    }
  }

  if (await exists(join(userHome, moreAgentFolders.cursor))) {
    const tools = await attempt(files.cursorMcp, (file) => cursorMcpWith(file, cli));
    const ownHooks = cli !== undefined && options.cursorRunsClaudeHooks !== true;
    const hooks = await attempt(files.cursorHooks, (file) =>
      cursorHooksWith(file, ownHooks ? cli : undefined),
    );
    if (tools && hooks) {
      if (cli !== undefined) connected.push("cursor");
      say(
        cli === undefined
          ? "Took Varys out of Cursor's mcp.json and hooks.json."
          : ownHooks
            ? `Connected Cursor: Varys's tools in ${files.cursorMcp}, hooks in ${files.cursorHooks}.`
            : `Connected Cursor: Varys's tools in ${files.cursorMcp}; it runs Claude Code's Varys hooks.`,
      );
    }
  }
  return { connected, problems };
}
