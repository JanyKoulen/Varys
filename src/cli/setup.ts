import { access, cp, mkdir, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { varysMcpConfig } from "../agents/claude-code.js";
import { builtInAgents, defaultAgentId, findAgentKind } from "../agents/kinds.js";
import { runCommand } from "../agents/process.js";
import type { VarysPaths } from "../core/paths.js";
import { ensureAgentWorkspace, moveToGeneralFolder } from "../routines/workspace.js";
import { pickedKeys } from "../voice/config.js";
import type { Output } from "./commands.js";
import { defaultConfig, readConfigFile, type SpeechMode } from "./config.js";
import { defaultAgentStatus, defaultCliCommand, doctor } from "./doctor.js";
import { hookLocations, updateHooks } from "./hooks.js";
import { type ModelInstaller, modelInstallers } from "./models.js";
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
  if (findAgentKind(values.agent) === undefined) {
    const ids = builtInAgents.map((kind) => `"${kind.id}"`).join(", ");
    throw new Error(`--agent must be one of ${ids}`);
  }
  return {
    mode: values.local ? "local" : "openai",
    agent: values.agent,
    installModels: !values["skip-models"],
    register: !values["skip-register"],
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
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
        output.err(`Could not install ${installer.label}: ${(error as Error).message}`);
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
  for (const skills of await installSkill(userHome, deps.skillSource)) {
    say(`Installed the varys skill in ${skills}`);
  }

  const status = deps.agentStatus ?? defaultAgentStatus(paths);
  const exec = deps.exec ?? defaultExec;
  const cli = deps.cliCommand ?? defaultCliCommand();
  const ready: string[] = [];
  for (const name of ["claude-code", "codex"] as const) {
    const label = name === "codex" ? "Codex" : "Claude Code";
    const available = await status(name);
    if (!available.ok) {
      say(`${label}: ${available.reason ?? "not available"}; skipped.`);
      continue;
    }
    ready.push(name);
    if (options.register) {
      const registered = await registerMcp(name, exec, cli);
      say(
        registered
          ? `  Registered the varys MCP server with ${label}.`
          : `  Could not register the MCP server with ${label}.`,
      );
    }
  }

  if (options.register) {
    problems += await updateHooks({
      locations: hookLocations(deps.env, userHome),
      cli,
      say,
    });
    say("  Remove them any time with `varys hooks remove`.");
    say("  Restart open Claude Code sessions (quit and reopen the desktop app) to load them.");
  }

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

/**
 * Makes ~/.varys and the general folder, and writes config.json if there is none, with an empty
 * key slot for OpenAI's voices. Resolves with the config as it now is.
 */
export async function prepareHome(
  paths: VarysPaths,
  mode: SpeechMode,
  agent: SetupOptions["agent"],
  say: (line: string) => void,
): Promise<unknown> {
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
    const config = defaultConfig(mode, agent);
    await writeFile(paths.config, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    say(`Wrote config.json (${mode === "local" ? "local voices" : "OpenAI voices"}).`);
  }
  let config = await readConfigFile(paths.config);
  // An empty slot shows where the key goes, for each service the picked voices use.
  for (const key of pickedKeys(config)) {
    if (hasKeySlot(config, key.service)) continue;
    const root = config as Record<string, unknown>;
    const section = root[key.service];
    const kept = typeof section === "object" && section !== null ? section : {};
    config = { ...root, [key.service]: { ...kept, apiKey: "" } };
    await writeFile(paths.config, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    say(
      `Added an empty "${key.service}": { "apiKey": "" } to config.json for your ${key.title} key.`,
    );
  }
  return config;
}

/** Adds the walk-in routine when there are no routines yet. */
export async function addStarterRoutine(paths: VarysPaths, say: (line: string) => void) {
  const routines = (await readdir(paths.routines)).filter((file) => file.endsWith(".md"));
  if (routines.length === 0) {
    await writeFile(join(paths.routines, "walk-in.md"), entranceRoutine);
    say("Added routines/walk-in.md (greets you when you walk in).");
  }
}

/** Copies the varys skill to each agent that is installed; resolves with where it went. */
export async function installSkill(userHome: string, source?: string): Promise<string[]> {
  const skillSource = source ?? fileURLToPath(new URL("../../skills/varys/", import.meta.url));
  const installed: string[] = [];
  if (!(await exists(skillSource))) return installed;
  for (const [agentHome, skills] of [
    [".claude", join(userHome, ".claude", "skills", "varys")],
    [".codex", join(userHome, ".agents", "skills", "varys")],
  ] as const) {
    if (await exists(join(userHome, agentHome))) {
      await cp(skillSource, skills, { recursive: true, force: true });
      installed.push(skills);
    }
  }
  return installed;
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
  const mcp = [...cli, "mcp"];
  const command = name === "codex" ? "codex" : "claude";
  const scope = name === "codex" ? [] : ["--scope", "user"];
  await exec(command, ["mcp", "remove", ...scope, "varys"]);
  // Claude Code keeps Varys's few tools always loaded, so a session using one doesn't first
  // spend a step looking it up.
  const [mcpCommand = "", ...mcpArgs] = mcp;
  const add =
    name === "codex"
      ? ["mcp", "add", "varys", "--", ...mcp]
      : [
          "mcp",
          "add-json",
          ...scope,
          "varys",
          JSON.stringify(varysMcpConfig(mcpCommand, mcpArgs).mcpServers.varys),
        ];
  return (await exec(command, add)) === 0;
}
