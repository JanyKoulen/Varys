import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import { agentLabel } from "../agents/kinds.js";
import { defined } from "../core/defined.js";
import { exists } from "../core/files.js";
import type { VarysPaths } from "../core/paths.js";
import { setCodexToolTimeout, toolTimeoutSeconds } from "./codex-config.js";
import { hookLocations, hookStatus, type TrustCodexHooks, updateHooks } from "./hooks.js";
import { connectMoreAgents, type MoreAgent, moreAgentInstalled } from "./more-agents.js";
import {
  claudePluginId,
  type Exec,
  installClaudePlugin,
  isCopiedSkill,
  packageRoot,
  pluginFolder,
  recordNode,
  removeOldClaudeSetup,
} from "./plugin.js";

// The agents `varys setup` gives Varys. Each of their sessions gets Varys's tools (its MCP
// server), hooks that tell Varys what the session is doing (for OpenCode, a plugin that does the
// same), and the varys skill. Setup finds which of them are on this computer and connects the
// ones the user picks.

/** The agents setup can connect, in the order it lists them. */
export const connectableAgents = [
  "claude-code",
  "codex",
  "opencode",
  "gemini-cli",
  "cursor",
] as const;
export type ConnectableAgent = (typeof connectableAgents)[number];

/** The agents Varys also starts itself, which must be signed in, not only installed. */
const startable = ["claude-code", "codex"] as const;
type StartableAgent = (typeof startable)[number];
const isStartable = (id: ConnectableAgent): id is StartableAgent =>
  (startable as readonly string[]).includes(id);

/**
 * What an agent's sessions get from Varys: its tools, hooks that tell Varys when a session
 * starts, finishes or needs the user, and the skill that says how to use Varys.
 */
export type AgentPart = "tools" | "hooks" | "skill";

/** One agent setup can connect, as found on this computer. */
export interface FoundAgent {
  id: ConnectableAgent;
  label: string;
  /** Installed, and signed in if Varys also starts it: setup can connect it. */
  ready: boolean;
  /** On this computer, ready or not: one that isn't ready may only need signing in. */
  installed: boolean;
  /** Why it isn't ready, e.g. "Codex is not logged in; run `codex login`". */
  reason?: string;
  gets: readonly AgentPart[];
}

/** Whether an agent Varys starts is installed and signed in, and if not, why. */
export type AgentCheck = (
  name: string,
) => Promise<{ ok: boolean; reason?: string; installed?: true }>;

export interface FindOptions {
  userHome: string;
  status: AgentCheck;
  platform?: NodeJS.Platform;
}

/**
 * Every agent setup can connect, each found ready or not. Claude Code and Codex are asked
 * whether they are signed in; the others need no sign-in for Varys, only to be installed.
 */
export async function findAgents(options: FindOptions): Promise<FoundAgent[]> {
  return Promise.all(
    connectableAgents.map(async (id): Promise<FoundAgent> => {
      const found: { ok: boolean; reason?: string; installed?: true } = isStartable(id)
        ? await options.status(id)
        : (await moreAgentInstalled(options.userHome, id))
          ? { ok: true }
          : { ok: false, reason: "not installed" };
      return {
        id,
        label: agentLabel(id),
        ready: found.ok,
        installed: found.ok || found.installed === true,
        ...(found.ok || found.reason === undefined ? {} : { reason: found.reason }),
        gets: agentParts(id, options.platform ?? process.platform),
      };
    }),
  );
}

/** OpenCode's plugin, which tells Varys about its sessions, runs `varys` with /bin/sh. */
function agentParts(id: ConnectableAgent, platform: NodeJS.Platform): AgentPart[] {
  return id === "opencode" && platform === "win32"
    ? ["tools", "skill"]
    : ["tools", "hooks", "skill"];
}

/**
 * Copies the varys skill to where the given agents read skills; resolves with where it went.
 * Codex, OpenCode, Gemini CLI and Cursor share ~/.agents/skills. Claude Code gets the skill
 * with its plugin instead, where it can.
 */
export async function installSkill(
  userHome: string,
  source: string,
  agents: readonly ConnectableAgent[],
): Promise<string[]> {
  if (!(await exists(source))) return [];
  const folders = [
    ...(agents.includes("claude-code") ? [join(userHome, ".claude", "skills", "varys")] : []),
    ...(agents.some((id) => id !== "claude-code")
      ? [join(userHome, ".agents", "skills", "varys")]
      : []),
  ];
  for (const folder of folders) await cp(source, folder, { recursive: true, force: true });
  return folders;
}

export interface ConnectOptions {
  /** The agents to connect: found ready, and picked by the user. */
  agents: readonly ConnectableAgent[];
  paths: VarysPaths;
  env: NodeJS.ProcessEnv;
  userHome: string;
  exec: Exec;
  cli: string[];
  say: (line: string) => void;
  skillSource?: string;
  packageRoot?: string;
  platform?: NodeJS.Platform;
  /** How Varys's Codex hooks are trusted once installed; by default the Codex on PATH says how. */
  trustCodex?: TrustCodexHooks;
}

export interface Connected {
  problems: number;
  /** Each agent asked for, and whether it is connected. */
  agents: Partial<Record<ConnectableAgent, boolean>>;
  /** Claude Code got Varys as the plugin rather than piece by piece. */
  plugin: boolean;
}

/**
 * Connects each of the given agents to Varys: Claude Code with the Varys plugin, which brings
 * the tools, the hooks and the skill in one piece; Codex with its MCP server, its hooks and the
 * skill; OpenCode, Gemini CLI and Cursor in their own settings (src/setup/more-agents.ts). Where
 * the plugin can't be installed (on Windows, or when Claude Code refuses it), Claude Code is
 * connected piece by piece instead.
 */
export async function connectAgents(options: ConnectOptions): Promise<Connected> {
  const { agents: wanted, exec, cli, say, userHome } = options;
  const root = options.packageRoot ?? packageRoot();
  const locations = hookLocations(options.env, userHome);
  const agents: Connected["agents"] = {};
  let problems = 0;
  let plugin = false;
  await recordNode(options.paths);

  if (wanted.includes("claude-code")) {
    // The plugin's `varys` command is a shell script.
    plugin =
      (options.platform ?? process.platform) !== "win32" && (await installClaudePlugin(exec, root));
    if (plugin) {
      agents["claude-code"] = true;
      say(
        `Installed the Varys plugin in Claude Code: its tools, hooks and skill, from ${pluginFolder(root)}.`,
      );
      const removed = await removeOldClaudeSetup({ exec, locations, userHome });
      if (removed.length > 0) {
        say(`  Took out what an earlier setup added one by one: ${removed.join(", ")}.`);
      }
      say(`  Turn it off any time with \`claude plugin disable ${claudePluginId}\`.`);
    } else {
      say(
        "Couldn't install the Varys plugin in Claude Code; connecting it piece by piece instead.",
      );
      agents["claude-code"] = await registerMcp("claude-code", exec, cli);
      say(
        agents["claude-code"]
          ? "  Registered the varys MCP server with Claude Code."
          : "  Could not register the MCP server with Claude Code.",
      );
    }
  }
  if (wanted.includes("codex")) {
    agents.codex = await registerMcp("codex", exec, cli);
    say(
      agents.codex
        ? "  Registered the varys MCP server with Codex."
        : "  Could not register the MCP server with Codex.",
    );
    if (agents.codex) {
      const longer = await setCodexToolTimeout(locations.codexConfig, toolTimeoutSeconds);
      say(
        longer
          ? `  Codex waits up to ${toolTimeoutSeconds / 60} minutes for Varys's tools, so a watch runs its full time.`
          : `  Couldn't find Varys's server in ${locations.codexConfig}; Codex gives its tools a minute.`,
      );
    }
  }

  // The plugin brings Claude Code its skill and its hooks.
  const pieceByPiece = plugin ? wanted.filter((id) => id !== "claude-code") : wanted;
  for (const skills of await installSkill(
    userHome,
    options.skillSource ?? join(pluginFolder(root), "skills", "varys"),
    pieceByPiece,
  )) {
    say(`Installed the varys skill in ${skills}`);
  }
  const hooked = pieceByPiece.filter(isStartable);
  if (hooked.length > 0) {
    const hookProblems = await updateHooks({
      locations,
      cli,
      say,
      agents: hooked,
      ...defined({ platform: options.platform, trustCodex: options.trustCodex }),
    });
    problems += hookProblems;
    if (hookProblems > 0) {
      for (const id of hooked) agents[id] = false;
    }
  }
  // OpenCode, Gemini CLI and Cursor: Varys starts none of them, so they need no sign-in.
  const more = wanted.filter((id): id is MoreAgent => !isStartable(id));
  if (more.length > 0) {
    const result = await connectMoreAgents({
      agents: more,
      userHome,
      cli,
      say,
      cursorRunsClaudeHooks: (await hookStatus(locations)).claude,
      exec,
      packageRoot: root,
      platform: options.platform,
    });
    problems += result.problems;
    for (const id of more) agents[id] = result.connected.includes(id);
  }
  return { problems, agents, plugin };
}

export interface DisconnectOptions {
  /** The agents to take Varys out of. */
  agents: readonly ConnectableAgent[];
  /** The agents that keep Varys, which may read the same copy of the skill. */
  keep: readonly ConnectableAgent[];
  env: NodeJS.ProcessEnv;
  userHome: string;
  exec: Exec;
  say: (line: string) => void;
}

/**
 * Takes Varys out of each of the given agents: Claude Code's plugin, and what an earlier setup
 * added to it piece by piece; Codex's MCP server and hooks; OpenCode's, Gemini CLI's and
 * Cursor's settings. The copy of the skill they share goes once no agent that keeps Varys reads
 * it. An agent that never had Varys is left as it is. Resolves with the number of problems.
 */
export async function disconnectAgents(options: DisconnectOptions): Promise<number> {
  const { agents, exec, say, userHome } = options;
  const locations = hookLocations(options.env, userHome);
  let problems = 0;
  if (agents.includes("claude-code")) {
    const uninstalled =
      (await exec("claude", ["plugin", "uninstall", claudePluginId, "--scope", "user"])) === 0;
    const removed = [
      ...(uninstalled ? ["the Varys plugin"] : []),
      ...(await removeOldClaudeSetup({ exec, locations, userHome })),
    ];
    if (removed.length > 0) say(`Took Varys out of Claude Code: ${removed.join(", ")}.`);
  }
  if (agents.includes("codex")) {
    if ((await exec("codex", ["mcp", "remove", "varys"])) === 0) {
      say("Took the varys MCP server out of Codex.");
    }
    problems += await updateHooks({ locations, say, agents: ["codex"] });
  }
  const more = agents.filter((id): id is MoreAgent => !isStartable(id));
  if (more.length > 0) {
    problems += (await connectMoreAgents({ agents: more, userHome, say })).problems;
  }
  const shared = join(userHome, ".agents", "skills", "varys");
  const readers = (list: readonly ConnectableAgent[]) => list.some((id) => id !== "claude-code");
  if (readers(agents) && !readers(options.keep) && (await isCopiedSkill(shared))) {
    await rm(shared, { recursive: true, force: true });
    say(`Took the varys skill out of ${shared}.`);
  }
  return problems;
}

/**
 * Registers the varys MCP server with an agent, replacing an earlier registration, which may
 * point at another copy of Varys. Resolves with whether it worked.
 */
async function registerMcp(name: StartableAgent, exec: Exec, cli: string[]): Promise<boolean> {
  // Codex's server gets longer per tool call in its config.toml, and is told how long.
  const mcp =
    name === "codex"
      ? [...cli, "mcp", "--tool-timeout", String(toolTimeoutSeconds)]
      : [...cli, "mcp"];
  const command = name === "codex" ? "codex" : "claude";
  const scope = name === "codex" ? [] : ["--scope", "user"];
  await exec(command, ["mcp", "remove", ...scope, "varys"]);
  // Claude Code looks Varys's tools up when a session needs them, so the user's sessions don't
  // each carry their descriptions. Varys's own runs load them up front.
  const [mcpCommand = "", ...mcpArgs] = mcp;
  const add =
    name === "codex"
      ? ["mcp", "add", "varys", "--", ...mcp]
      : [
          "mcp",
          "add-json",
          ...scope,
          "varys",
          JSON.stringify({ type: "stdio", command: mcpCommand, args: mcpArgs }),
        ];
  return (await exec(command, add)) === 0;
}
