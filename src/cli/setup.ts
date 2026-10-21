import { access, cp, mkdir, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runCommand } from "../agents/process.js";
import type { VarysPaths } from "../core/paths.js";
import { ensureAgentWorkspace } from "../routines/workspace.js";
import type { Output } from "./commands.js";
import { defaultConfig, readConfigFile, type SpeechMode, usesOpenAI } from "./config.js";
import { defaultAgentStatus, defaultCliCommand, doctor } from "./doctor.js";
import { hookLocations, updateHooks } from "./hooks.js";
import { type ModelInstaller, modelInstallers } from "./models.js";
import { addChannelAlias, channelCommand, shellRcFile } from "./shell-alias.js";
import { entranceRoutine, talkRoutine } from "./starter-routines.js";

export { defaultCliCommand } from "./doctor.js";

export interface SetupOptions {
  mode: SpeechMode;
  agent: "claude-code" | "codex";
  installModels: boolean;
  register: boolean;
  /** Add a `claude` alias that loads the Varys channel: ask, or the user said yes or no. */
  alias: "ask" | "yes" | "no";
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
  agentStatus?: (name: "claude-code" | "codex") => Promise<{ ok: boolean; reason?: string }>;
  skillSource?: string;
  /** How agents should run this CLI: the node binary and the entry point. */
  cliCommand?: string[];
  /** Asks a yes/no question in the terminal; absent when nobody is there to answer. */
  ask?: (question: string) => Promise<boolean>;
  platform?: NodeJS.Platform;
  /** Checks everything once setup is done; resolves with the number of problems. */
  verify?: () => Promise<number>;
}

export function parseSetupArgs(args: string[]): SetupOptions {
  const { values } = parseArgs({
    args,
    options: {
      local: { type: "boolean", default: false },
      agent: { type: "string", default: "claude-code" },
      "skip-models": { type: "boolean", default: false },
      "skip-register": { type: "boolean", default: false },
      alias: { type: "boolean", default: false },
      "no-alias": { type: "boolean", default: false },
    },
  });
  if (values.agent !== "claude-code" && values.agent !== "codex") {
    throw new Error('--agent must be "claude-code" or "codex"');
  }
  return {
    mode: values.local ? "local" : "openai",
    agent: values.agent,
    installModels: !values["skip-models"],
    register: !values["skip-register"],
    alias: values["no-alias"] ? "no" : values.alias ? "yes" : "ask",
  };
}

function hasKeySlot(config: unknown): boolean {
  const openai =
    typeof config === "object" && config !== null
      ? (config as Record<string, unknown>).openai
      : undefined;
  return typeof openai === "object" && openai !== null && "apiKey" in openai;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function defaultExec(command: string, args: string[]): Promise<number | null> {
  return runCommand(command, args, { cwd: homedir(), env: process.env, timeoutMs: 30_000 }).then(
    (result) => (result.spawnError === undefined ? result.exitCode : null),
  );
}

function formatMegabytes(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`;
}

/**
 * Sets up ~/.varys (folders, config, local models, starter routines, an empty profile) and
 * connects the agents (MCP server, skill, hooks, optionally the channel alias), then checks it
 * all with the doctor. Safe to run again: it keeps what's there and points stale pieces here.
 */
export async function setup(options: SetupOptions, deps: SetupDependencies): Promise<number> {
  const { paths, output } = deps;
  const say = output.out;
  let problems = 0;

  await mkdir(paths.home, { recursive: true, mode: 0o700 });
  await mkdir(paths.routines, { recursive: true });
  await ensureAgentWorkspace(paths);
  say(`Varys folder: ${paths.home}`);

  if (await exists(paths.config)) {
    say("Kept the existing config.json.");
  } else {
    const config = defaultConfig(options.mode, options.agent);
    await writeFile(paths.config, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    say(`Wrote config.json (${options.mode === "local" ? "local voices" : "OpenAI voices"}).`);
  }
  let config = await readConfigFile(paths.config);
  if (usesOpenAI(config) && !hasKeySlot(config)) {
    const root = config as Record<string, unknown>;
    const openai = typeof root.openai === "object" && root.openai !== null ? root.openai : {};
    config = { ...root, openai: { ...openai, apiKey: "" } };
    await writeFile(paths.config, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    say('Added an empty "openai": { "apiKey": "" } to config.json for your OpenAI key.');
  }

  if (options.installModels) {
    const installers = await (deps.installers ?? modelInstallers)(config, paths);
    for (const installer of installers) {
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
        problems += 1;
        output.err(`Could not install ${installer.label}: ${(error as Error).message}`);
      }
    }
  }

  const routines = (await readdir(paths.routines)).filter((file) => file.endsWith(".md"));
  if (routines.length === 0) {
    await writeFile(join(paths.routines, "walk-in.md"), entranceRoutine);
    await writeFile(join(paths.routines, "talk.md"), talkRoutine);
    say("Added routines/walk-in.md (greets you when you walk in)");
    say('  and routines/talk.md (answers "Hey Varys, …").');
  }

  const userHome = deps.userHome ?? homedir();
  const skillSource =
    deps.skillSource ?? fileURLToPath(new URL("../../skills/varys/", import.meta.url));
  if (await exists(skillSource)) {
    for (const [agentHome, skills] of [
      [".claude", join(userHome, ".claude", "skills", "varys")],
      [".codex", join(userHome, ".agents", "skills", "varys")],
    ] as const) {
      if (await exists(join(userHome, agentHome))) {
        await cp(skillSource, skills, { recursive: true, force: true });
        say(`Installed the varys skill in ${skills}`);
      }
    }
  }

  const status = deps.agentStatus ?? defaultAgentStatus(paths);
  const exec = deps.exec ?? defaultExec;
  const cli = deps.cliCommand ?? defaultCliCommand();
  const mcp = [...cli, "mcp"];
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
      const command = name === "codex" ? "codex" : "claude";
      const scope = name === "codex" ? [] : ["--scope", "user"];
      // Replaces an earlier registration, which may point at another copy of Varys.
      await exec(command, ["mcp", "remove", ...scope, "varys"]);
      const code = await exec(command, ["mcp", "add", ...scope, "varys", "--", ...mcp]);
      say(
        code === 0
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
  }

  if (options.register && ready.includes("claude-code")) {
    await offerAlias(options, deps, userHome);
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
        ...(deps.platform === undefined ? {} : { platform: deps.platform }),
      }))
  )();

  say("");
  say(
    problems === 0
      ? "Setup finished."
      : `Setup finished with ${problems} problem${problems === 1 ? "" : "s"}; see above.`,
  );
  say("Next:");
  say("  1. Run `varys start` and open the console link it prints in Chrome.");
  say("  2. Pick your camera, microphone and speaker, then click Start camera and microphone.");
  say("  3. To add a phone, click Add a phone in the console and scan the QR code with a phone");
  say("     on the same Wi-Fi.");
  say("  4. Run `varys doctor` while Varys runs to check everything, camera and microphone too.");
  return problems === 0 ? 0 : 1;
}

async function offerAlias(
  options: SetupOptions,
  deps: SetupDependencies,
  userHome: string,
): Promise<void> {
  const say = deps.output.out;
  const rc = shellRcFile(deps.env, userHome, deps.platform);
  if (rc === undefined) {
    say(`To talk to Claude Code sessions by voice, start them with \`${channelCommand}\`.`);
    return;
  }
  const question =
    `Add a \`claude\` alias to ${rc} so Claude Code sessions can hear you through Varys? ` +
    "It uses Claude Code's channels, a research preview. The file is backed up first. [y/N] ";
  const wanted =
    options.alias === "yes" ||
    (options.alias === "ask" && deps.ask !== undefined && (await deps.ask(question)));
  if (!wanted) {
    say(
      "No `claude` alias added. Run `varys setup --alias` later, or start Claude Code with " +
        `\`${channelCommand}\`.`,
    );
    return;
  }
  const added = await addChannelAlias(rc);
  if (added.result === "exists") {
    say(`The \`claude\` alias in ${rc} already loads the Varys channel.`);
  } else if (added.result === "taken") {
    say(
      `You already have a \`claude\` alias in ${rc}; left it as it is. Add ` +
        "`--dangerously-load-development-channels server:varys` to it for voice.",
    );
  } else {
    say(`Added the \`claude\` alias to ${rc}; it works in new terminals.`);
    if (added.backup !== undefined) say(`  Backup: ${added.backup}`);
  }
}
