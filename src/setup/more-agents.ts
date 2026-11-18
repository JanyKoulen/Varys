import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { hookQuote as quote } from "../agents/claude-code.js";
import { exists, writePrivateFile } from "../core/files.js";
import { errorMessage, isRecord, recordOrEmpty } from "../core/unknown.js";
import { toolTimeoutSeconds } from "./codex-config.js";
import { readJsonObject, withoutVarys } from "./hooks.js";
import type { Exec } from "./plugin.js";

// Gemini CLI, Cursor and OpenCode: Varys doesn't start them, but the user's sessions in them
// get Varys as Claude Code's and Codex's do. Each gets the varys MCP server, for the tools, and
// a way to tell Varys about its sessions, so Varys lists them and says when one finishes or
// needs the user: Gemini CLI's and Cursor's hooks call `varys notify`, whose payloads
// `inClaudeCodeTerms` in src/chats/notify.ts reads; OpenCode has no command hooks and gets
// Varys's plugin instead (src/opencode), which also lets the user's words reach its sessions.
// All three read the varys skill from ~/.agents/skills, which setup fills.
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
  /** Varys's plugin among OpenCode's global plugins, `~/.config/opencode/plugins/varys.js`. */
  openCodePlugin: string;
}

export function moreAgentFiles(home: string): MoreAgentFiles {
  return {
    geminiSettings: join(home, ".gemini", "settings.json"),
    cursorMcp: join(home, ".cursor", "mcp.json"),
    cursorHooks: join(home, ".cursor", "hooks.json"),
    openCodePlugin: join(home, ".config", "opencode", "plugins", "varys.js"),
  };
}

/** Whether the agent is installed for this user: it keeps its settings in this folder. */
export const moreAgentFolders = {
  "gemini-cli": ".gemini",
  cursor: ".cursor",
  opencode: join(".config", "opencode"),
} as const;
export type MoreAgent = keyof typeof moreAgentFolders;
const moreAgents = Object.keys(moreAgentFolders) as MoreAgent[];

/**
 * Whether the agent is installed for this user. OpenCode may keep only its data, in
 * ~/.local/share/opencode, until the user changes a setting.
 */
export async function moreAgentInstalled(userHome: string, agent: MoreAgent): Promise<boolean> {
  return (
    (await exists(join(userHome, moreAgentFolders[agent]))) ||
    (agent === "opencode" && (await exists(join(userHome, ".local", "share", "opencode"))))
  );
}

/** The agents of these three that are installed for this user. */
export async function installedMoreAgents(userHome: string): Promise<MoreAgent[]> {
  const installed = await Promise.all(
    moreAgents.map(async (agent) => ((await moreAgentInstalled(userHome, agent)) ? agent : [])),
  );
  return installed.flat();
}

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

/**
 * OpenCode waits for an MCP tool call as long as its `experimental.mcp_timeout` says, a minute
 * unless the user set it, so `watch` keeps to that.
 */
const openCodeToolTimeoutSeconds = 60;

/**
 * The `opencode mcp add` arguments for Varys's server. `--tool-timeout=60` is one word: OpenCode
 * stores a bare number as a number, which its own config check then refuses.
 */
export function openCodeMcpArgs(cli: readonly string[]): string[] {
  return [
    "mcp",
    "add",
    "varys",
    "--",
    ...cli,
    "mcp",
    `--tool-timeout=${openCodeToolTimeoutSeconds}`,
  ];
}

/** The one-line file in OpenCode's plugins folder that loads Varys's plugin from this copy. */
export function openCodePluginFile(entry: string): string {
  return [
    "// Added by `varys setup`: Varys's plugin for OpenCode, from this copy of Varys.",
    "// `varys hooks remove` takes it out again.",
    `export { VarysPlugin } from ${JSON.stringify(pathToFileURL(entry).href)};`,
    "",
  ].join("\n");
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
  /** The agents to connect, or take Varys out of; by default, each one that is installed. */
  agents?: readonly MoreAgent[];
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
  /** Runs OpenCode's own command, which adds MCP servers to its config in its own format. */
  exec?: Exec;
  /** This copy of Varys, whose OpenCode plugin OpenCode loads. */
  packageRoot?: string;
  platform?: NodeJS.Platform;
}

/**
 * Connects Gemini CLI, Cursor and OpenCode to Varys, or with no `cli` takes Varys out again.
 * Resolves with the agents connected and the number of problems.
 */
export async function connectMoreAgents(
  options: MoreAgentOptions,
): Promise<{ connected: MoreAgent[]; problems: number }> {
  const { userHome, cli, say } = options;
  const files = moreAgentFiles(userHome);
  const agents = options.agents ?? (await installedMoreAgents(userHome));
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

  if (
    agents.includes("gemini-cli") &&
    (await attempt(files.geminiSettings, (file) => geminiSettingsWith(file, cli)))
  ) {
    if (cli !== undefined) connected.push("gemini-cli");
    say(
      cli === undefined
        ? `Took Varys out of Gemini CLI's ${files.geminiSettings}.`
        : `Connected Gemini CLI: Varys's tools and hooks in ${files.geminiSettings}.`,
    );
  }

  if (agents.includes("cursor")) {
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
  if (agents.includes("opencode")) {
    if (await connectOpenCode(options, files.openCodePlugin)) {
      if (cli !== undefined) connected.push("opencode");
    } else {
      problems += 1;
    }
  }
  return { connected, problems };
}

/**
 * Gives OpenCode Varys's MCP server, through its own `opencode mcp add`, and Varys's plugin,
 * which reports its sessions and lets the user's words reach them (src/opencode). Its config
 * may be JSON with comments, which Varys doesn't rewrite itself. Resolves with whether it worked.
 */
async function connectOpenCode(options: MoreAgentOptions, plugin: string): Promise<boolean> {
  const { cli, say } = options;
  if (cli === undefined) {
    await rm(plugin, { force: true });
    say(
      `Took Varys's plugin out of OpenCode. Its tools stay in OpenCode's config until you remove "varys" under "mcp" there.`,
    );
    return true;
  }
  const added =
    options.exec === undefined ? null : await options.exec("opencode", openCodeMcpArgs(cli));
  // The plugin runs Varys's `varys` script with /bin/sh.
  const withPlugin =
    (options.platform ?? process.platform) !== "win32" && options.packageRoot !== undefined;
  try {
    if (withPlugin) {
      await mkdir(dirname(plugin), { recursive: true });
      await writeFile(
        plugin,
        openCodePluginFile(join(options.packageRoot as string, "dist", "opencode", "plugin.js")),
      );
    }
  } catch (error) {
    say(`Could not write ${plugin}: ${errorMessage(error)}`);
    return false;
  }
  if (added !== 0) {
    say("Could not add Varys's tools to OpenCode with `opencode mcp add`.");
    return false;
  }
  say(
    withPlugin
      ? `Connected OpenCode: Varys's tools, and its plugin in ${plugin}. Restart OpenCode to load them.`
      : "Connected OpenCode: Varys's tools. Restart OpenCode to load them.",
  );
  return true;
}

/** How one of these agents is connected to this copy of Varys, as `varys doctor` says it. */
export interface MoreAgentStatus {
  agent: MoreAgent;
  /** Connected to this copy; missing: no Varys there; stale: an older setup or another copy. */
  state: "connected" | "missing" | "stale" | "unreadable";
  /** The file that says so. */
  file: string;
}

/** JSON with every array sorted, so the order of the user's own entries doesn't count. */
function unordered(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(unordered).sort().join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${unordered(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Whether `with` would add Varys to the file, change it, or leave it as it is. */
async function jsonState(
  path: string,
  withVarys: (file: Json, cli: readonly string[] | undefined) => Json,
  cli: readonly string[],
): Promise<MoreAgentStatus["state"]> {
  let file: Json;
  try {
    file = await readJsonObject(path);
  } catch {
    return "unreadable";
  }
  if (unordered(withVarys(file, cli)) === unordered(file)) return "connected";
  return unordered(withVarys(file, undefined)) === unordered(file) ? "missing" : "stale";
}

/** The worse of two states, for an agent Varys sets up in two files. */
function worse(a: MoreAgentStatus["state"], b: MoreAgentStatus["state"]): MoreAgentStatus["state"] {
  const order = ["connected", "stale", "missing", "unreadable"] as const;
  return order[Math.max(order.indexOf(a), order.indexOf(b))] ?? a;
}

/**
 * How Gemini CLI, Cursor and OpenCode are connected to this copy of Varys, for each one that is
 * installed: the files `connectMoreAgents` writes, compared with what it would write now.
 * OpenCode keeps Varys's tools in a config only its own command edits, so only its plugin is
 * checked, and only where the plugin runs.
 */
export async function moreAgentStatus(
  options: Pick<
    MoreAgentOptions,
    "userHome" | "cursorRunsClaudeHooks" | "packageRoot" | "platform"
  > & { cli: readonly string[] },
): Promise<MoreAgentStatus[]> {
  const { userHome, cli } = options;
  const files = moreAgentFiles(userHome);
  const statuses: MoreAgentStatus[] = [];
  if (await exists(join(userHome, moreAgentFolders["gemini-cli"]))) {
    statuses.push({
      agent: "gemini-cli",
      state: await jsonState(files.geminiSettings, geminiSettingsWith, cli),
      file: files.geminiSettings,
    });
  }
  if (await exists(join(userHome, moreAgentFolders.cursor))) {
    const tools = await jsonState(files.cursorMcp, cursorMcpWith, cli);
    const hooks = await jsonState(
      files.cursorHooks,
      (file, each) =>
        cursorHooksWith(file, options.cursorRunsClaudeHooks === true ? undefined : each),
      cli,
    );
    statuses.push({
      agent: "cursor",
      state: worse(tools, hooks),
      file: tools === "connected" ? files.cursorHooks : files.cursorMcp,
    });
  }
  if (
    (options.platform ?? process.platform) !== "win32" &&
    options.packageRoot !== undefined &&
    (await exists(join(userHome, moreAgentFolders.opencode)))
  ) {
    const wanted = openCodePluginFile(join(options.packageRoot, "dist", "opencode", "plugin.js"));
    const found = await readFile(files.openCodePlugin, "utf8").catch(() => undefined);
    statuses.push({
      agent: "opencode",
      state: found === undefined ? "missing" : found === wanted ? "connected" : "stale",
      file: files.openCodePlugin,
    });
  }
  return statuses;
}
