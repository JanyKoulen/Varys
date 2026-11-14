import { cp, mkdir, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  agentLabel,
  builtInAgents,
  defaultAgentId,
  findAgentKind,
  noAgentId,
} from "../agents/kinds.js";
import { runCommand } from "../agents/process.js";
import {
  ConfigError,
  defaultConfig,
  parseAppConfig,
  readConfigFile,
  type SpeechMode,
} from "../app/config.js";
import { exists, writePrivateFile } from "../core/files.js";
import { type Output, UsageError } from "../core/output.js";
import type { VarysPaths } from "../core/paths.js";
import { errorMessage, recordOrEmpty } from "../core/unknown.js";
import { ensureAgentWorkspace, moveToGeneralFolder } from "../memory/workspace.js";
import { buildMacAudio } from "../sensors/mac-audio.js";
import { pickedKeys } from "../voice/config.js";
import { setCodexToolTimeout, toolTimeoutSeconds } from "./codex-config.js";
import { type AgentName, defaultAgentStatus, defaultCliCommand, doctor } from "./doctor.js";
import { hookLocations, hookStatus, updateHooks } from "./hooks.js";
import { type ModelInstaller, modelInstallers } from "./models.js";
import { connectMoreAgents, moreAgentFolders } from "./more-agents.js";
import {
  claudePluginId,
  type Exec,
  installClaudePlugin,
  packageRoot,
  pluginFolder,
  recordNode,
  removeOldClaudeSetup,
} from "./plugin.js";
import { hasKeySlot } from "./service-key.js";
import { entranceRoutine } from "./starter-routines.js";

export { defaultCliCommand } from "./doctor.js";

export interface SetupOptions {
  mode: SpeechMode;
  /** The agent Varys starts, by its id. */
  agent: string;
  installModels: boolean;
  register: boolean;
}

export interface SetupDependencies {
  paths: VarysPaths;
  output: Output;
  env: NodeJS.ProcessEnv;
  /** The user's home folder, where agents keep their skills. */
  userHome?: string;
  installers?: (config: unknown, paths: VarysPaths) => Promise<ModelInstaller[]>;
  /** Runs an agent CLI command for registration; resolves with the exit code. */
  exec?: (command: string, args: string[]) => Promise<number | null>;
  agentStatus?: (name: string) => Promise<{ ok: boolean; reason?: string }>;
  skillSource?: string;
  /** How agents should run this CLI: the node binary and the entry point. */
  cliCommand?: string[];
  /** This copy of Varys, whose plugin Claude Code gets; by default, the one running. */
  packageRoot?: string;
  platform?: NodeJS.Platform;
  /** Builds the Mac's audio helper; by default, with the Mac's Swift compiler. */
  buildMacAudio?: BuildMacAudio;
  /** Checks everything once setup is done; resolves with the number of problems. */
  verify?: () => Promise<number>;
}

export function parseSetupArgs(args: string[]): SetupOptions {
  const { values } = parseArgs({
    args,
    options: {
      local: { type: "boolean", default: false },
      agent: { type: "string", default: defaultAgentId },
      "skip-models": { type: "boolean", default: false },
      "skip-register": { type: "boolean", default: false },
    },
  });
  // "none": Varys starts no agent of its own, and the user's sessions use its tools.
  if (values.agent !== noAgentId && findAgentKind(values.agent) === undefined) {
    const ids = [...builtInAgents.map((kind) => kind.id), noAgentId].map((id) => `"${id}"`);
    throw new UsageError(`--agent must be one of ${ids.join(", ")}`);
  }
  return {
    mode: values.local ? "local" : "openai",
    agent: values.agent,
    installModels: !values["skip-models"],
    register: !values["skip-register"],
  };
}

export function defaultExec(command: string, args: string[]): Promise<number | null> {
  return runCommand(command, args, { cwd: homedir(), env: process.env, timeoutMs: 30_000 }).then(
    (result) => (result.spawnError === undefined ? result.exitCode : null),
  );
}

function formatMegabytes(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`;
}

/**
 * Sets up ~/.varys (folders, config, local models, starter routines, an empty profile) and
 * connects the agents (MCP server, skill, hooks), then checks it
 * all with the doctor. Safe to run again: it keeps what's there and points stale pieces here.
 */
export async function setup(options: SetupOptions, deps: SetupDependencies): Promise<number> {
  const { paths, output } = deps;
  const say = output.out;
  let problems = 0;

  const config = await prepareHome(paths, options.mode, options.agent, say);
  // Built while the models download, so the first start doesn't wait for it.
  const macAudio = prepareMacAudio(paths, config, {
    log: (line) => say(`  ${line}`),
    platform: deps.platform ?? process.platform,
    ...(deps.buildMacAudio === undefined ? {} : { build: deps.buildMacAudio }),
  });

  if (options.installModels) {
    const all = await (deps.installers ?? modelInstallers)(config, paths);
    const later = all.filter((installer) => installer.background);
    for (const installer of all.filter((installer) => !installer.background)) {
      try {
        let lastReported = 0;
        await installer.install((received, total) => {
          if (received - lastReported >= total / 4 || received === total) {
            lastReported = received;
            say(`  ${installer.label}: ${formatMegabytes(received)} of ${formatMegabytes(total)}`);
          }
        });
        say(`Model ready: ${installer.label}`);
      } catch (error) {
        // Counted once, by the check below, which lists every missing model.
        output.err(`Could not install ${installer.label}: ${errorMessage(error)}`);
      }
    }
    const missing: string[] = [];
    for (const installer of later) {
      if (!(await installer.installed())) missing.push(installer.label.replace(/ \(.*\)$/, ""));
    }
    if (missing.length > 0) {
      say(`Varys downloads the ${[...new Set(missing)].join(" and ")} itself once it runs.`);
    }
  }

  await addStarterRoutine(paths, say);

  const userHome = deps.userHome ?? homedir();
  const status = deps.agentStatus ?? defaultAgentStatus(paths);
  const exec = deps.exec ?? defaultExec;
  const cli = deps.cliCommand ?? defaultCliCommand();
  const ready: AgentName[] = [];
  for (const name of ["claude-code", "codex"] as const) {
    const available = await status(name);
    if (available.ok) {
      ready.push(name);
    } else {
      say(`${agentLabel(name)}: ${available.reason ?? "not available"}; skipped.`);
    }
  }

  if (options.register) {
    const connected = await connectAgents({
      ready,
      paths,
      env: deps.env,
      userHome,
      exec,
      cli,
      say,
      ...(deps.skillSource === undefined ? {} : { skillSource: deps.skillSource }),
      ...(deps.packageRoot === undefined ? {} : { packageRoot: deps.packageRoot }),
      ...(deps.platform === undefined ? {} : { platform: deps.platform }),
    });
    problems += connected.problems;
    if (ready.includes("claude-code")) {
      say("  Restart open Claude Code sessions (quit and reopen the desktop app) to load it.");
    }
  }

  const helper = await macAudio;
  if (helper !== undefined) say(macAudioLine(helper));

  say("");
  say("Checking everything…");
  problems += await (
    deps.verify ??
    (() =>
      doctor({
        paths,
        output,
        env: deps.env,
        userHome,
        cliCommand: cli,
        agentStatus: status,
      }))
  )();

  say("");
  say(
    problems === 0
      ? "Setup finished."
      : `Setup finished with ${problems} problem${problems === 1 ? "" : "s"}; see above.`,
  );
  say("Next:");
  say("  1. Run `varys` for the live view (Enter starts Varys), or `varys start`, and open the");
  say("     console link it prints in Chrome. On macOS, choose Allow if asked whether node may");
  say("     accept incoming network connections: phones get Varys's voice through it.");
  say("  2. Click Start camera and microphone. To add a phone, click Add a phone and scan the QR");
  say("     code with a phone on the same Wi-Fi.");
  say("  3. Under Microphone, camera and speaker, pick which device hears, sees and speaks.");
  say("     Everything is one place. For more, such as a garage with its own devices, ask");
  say('     Claude "help me set up Varys".');
  say("  4. Run `varys doctor` while Varys runs to check devices, audio and your sessions too.");
  return problems === 0 ? 0 : 1;
}

export type BuildMacAudio = typeof buildMacAudio;

/** How setup left the Mac's audio helper: built, or why not. */
export type MacAudioResult = { ok: true } | { ok: false; reason: string };

/**
 * Builds the small program through which Varys hears and speaks with the Mac's own microphone
 * and speakers, so that `varys start` doesn't stop for it. It is compiled here, with the Mac's
 * Swift compiler, and needs no download and no signing. Resolves with undefined when there is
 * nothing to build: not a Mac, or `"macAudio": false` in config.json.
 */
export async function prepareMacAudio(
  paths: VarysPaths,
  config: unknown,
  options: { log: (line: string) => void; platform: NodeJS.Platform; build?: BuildMacAudio },
): Promise<MacAudioResult | undefined> {
  if (options.platform !== "darwin") return undefined;
  if (recordOrEmpty(config).macAudio === false) return undefined;
  try {
    const built = await (options.build ?? buildMacAudio)(join(paths.home, "bin"), options.log);
    return built.ok ? { ok: true } : { ok: false, reason: built.reason };
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  }
}

export function macAudioLine(result: MacAudioResult): string {
  return result.ok
    ? "Mac audio: ready. Varys hears and speaks through the Mac's own microphone and speakers."
    : `Mac audio: not built (${result.reason}). Until it is, Varys hears and speaks through ` +
        "the console page in Chrome; the next `varys start` tries again.";
}

/**
 * Makes ~/.varys and the general folder, and writes config.json if there is none, with an empty
 * key slot for OpenAI's voices. Resolves with the config as it now is.
 *
 * A config.json that can't be read stops it before it changes anything: adding to a file it
 * doesn't understand could lose the user's settings.
 */
export async function prepareHome(
  paths: VarysPaths,
  mode: SpeechMode,
  agent: SetupOptions["agent"],
  say: (line: string) => void,
): Promise<Record<string, unknown>> {
  await checkExistingConfig(paths.config);
  await mkdir(paths.home, { recursive: true, mode: 0o700 });
  const moved = await moveToGeneralFolder(paths);
  await mkdir(paths.routines, { recursive: true });
  await ensureAgentWorkspace(paths);
  say(`Varys folder: ${paths.home}`);
  say(`Your routines, profile and Varys's instructions: ${paths.agent}`);
  if (moved.length > 0) say(`  moved there from ${paths.home}: ${moved.join(", ")}`);

  if (await exists(paths.config)) {
    say("Kept the existing config.json.");
  } else {
    await writeConfig(paths.config, defaultConfig(mode, agent));
    say(`Wrote config.json (${mode === "local" ? "local voices" : "OpenAI voices"}).`);
  }
  let config = await readConfigFile(paths.config);
  // An empty slot shows where the key goes, for each service the picked voices use.
  for (const key of pickedKeys(config)) {
    if (hasKeySlot(config, key.service)) continue;
    config = { ...config, [key.service]: { ...recordOrEmpty(config[key.service]), apiKey: "" } };
    await writeConfig(paths.config, config);
    say(
      `Added an empty "${key.service}": { "apiKey": "" } to config.json for your ${key.title} key.`,
    );
  }
  return config;
}

/** Throws a {@link ConfigError} that says how to fix it when config.json is there but broken. */
async function checkExistingConfig(path: string): Promise<void> {
  try {
    parseAppConfig(await readConfigFile(path));
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    throw new ConfigError(
      `${error.message}\nSetup changed nothing. Correct ${path}, or move it away and run ` +
        "`varys setup` again for a fresh one.",
    );
  }
}

/** Saves config.json whole, readable by the user only. */
function writeConfig(path: string, config: Record<string, unknown>): Promise<void> {
  return writePrivateFile(path, `${JSON.stringify(config, null, 2)}\n`);
}

/** Adds the walk-in routine when there are no routines yet. */
export async function addStarterRoutine(paths: VarysPaths, say: (line: string) => void) {
  const routines = (await readdir(paths.routines)).filter((file) => file.endsWith(".md"));
  if (routines.length === 0) {
    await writeFile(join(paths.routines, "walk-in.md"), entranceRoutine);
    say("Added routines/walk-in.md (greets you when you walk in).");
  }
}

/**
 * Copies the varys skill to each agent that is installed, of those asked for; resolves with
 * where it went. Claude Code gets the skill with the plugin instead, where it can.
 */
export async function installSkill(
  userHome: string,
  source?: string,
  agents: readonly AgentName[] = ["claude-code", "codex"],
): Promise<string[]> {
  const skillSource = source ?? join(pluginFolder(), "skills", "varys");
  const installed: string[] = [];
  if (!(await exists(skillSource))) return installed;
  // ~/.agents/skills is shared: Codex, Gemini CLI and Cursor all read it.
  const targets = [
    { homes: agents.includes("claude-code") ? [".claude"] : [], skills: [".claude", "skills"] },
    {
      homes: [...(agents.includes("codex") ? [".codex"] : []), ...Object.values(moreAgentFolders)],
      skills: [".agents", "skills"],
    },
  ];
  for (const target of targets) {
    const present = await Promise.all(target.homes.map((home) => exists(join(userHome, home))));
    if (!present.includes(true)) continue;
    const skills = join(userHome, ...target.skills, "varys");
    await cp(skillSource, skills, { recursive: true, force: true });
    installed.push(skills);
  }
  return installed;
}

export interface ConnectOptions {
  /** The agents that are installed and signed in. */
  ready: readonly AgentName[];
  paths: VarysPaths;
  env: NodeJS.ProcessEnv;
  userHome: string;
  exec: Exec;
  cli: string[];
  say: (line: string) => void;
  skillSource?: string;
  packageRoot?: string;
  platform?: NodeJS.Platform;
}

export interface Connected {
  problems: number;
  /** Each ready agent and whether it is connected. */
  agents: Partial<Record<AgentName, boolean>>;
  /** Claude Code got Varys as the plugin rather than piece by piece. */
  plugin: boolean;
}

/**
 * Connects each ready agent to Varys: Claude Code with the Varys plugin, which brings the tools,
 * the hooks and the skill in one piece, and Codex with its MCP server, its notify program and
 * the skill. Where the plugin can't be installed (on Windows, or when Claude Code refuses it),
 * Claude Code is connected piece by piece as before.
 */
export async function connectAgents(options: ConnectOptions): Promise<Connected> {
  const { ready, exec, cli, say, userHome } = options;
  const root = options.packageRoot ?? packageRoot();
  const locations = hookLocations(options.env, userHome);
  const agents: Connected["agents"] = {};
  let problems = 0;
  let plugin = false;
  await recordNode(options.paths);

  if (ready.includes("claude-code")) {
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
  if (ready.includes("codex")) {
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

  const skillAgents = plugin ? (["codex"] as const) : (["claude-code", "codex"] as const);
  for (const skills of await installSkill(
    userHome,
    options.skillSource ?? join(pluginFolder(root), "skills", "varys"),
    skillAgents,
  )) {
    say(`Installed the varys skill in ${skills}`);
  }
  const hookProblems = await updateHooks({
    locations,
    cli,
    say,
    ...(plugin ? { only: "codex" as const } : {}),
  });
  problems += hookProblems;
  if (hookProblems > 0) {
    for (const name of ready) agents[name] = false;
  }
  // Gemini CLI and Cursor: Varys starts neither, so they need no sign-in, only their folder.
  const more = await connectMoreAgents({
    userHome,
    cli,
    say,
    cursorRunsClaudeHooks: (await hookStatus(locations)).claude,
    exec,
    packageRoot: root,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
  });
  problems += more.problems;
  return { problems, agents, plugin };
}

/**
 * Registers the varys MCP server with an agent, replacing an earlier registration, which may
 * point at another copy of Varys. Resolves with whether it worked.
 */
export async function registerMcp(
  name: "claude-code" | "codex",
  exec: (command: string, args: string[]) => Promise<number | null>,
  cli: string[],
): Promise<boolean> {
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
