import { chmod, mkdir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { builtInAgents, defaultAgentId, findAgentKind, noAgentId } from "../agents/kinds.js";
import { runCommand } from "../agents/process.js";
import { defined } from "../core/defined.js";
import { exists, writePrivateFile } from "../core/files.js";
import { type Output, UsageError } from "../core/output.js";
import type { VarysPaths } from "../core/paths.js";
import { errorMessage, recordOrEmpty } from "../core/unknown.js";
import { ensureAgentWorkspace } from "../memory/workspace.js";
import { buildMacAudio } from "../sensors/mac-audio.js";
import { buildWindowsAudio } from "../sensors/windows-audio.js";
import { pickedKeys } from "../voice/config.js";
import { type AgentCheck, type ConnectableAgent, connectAgents, findAgents } from "./agents.js";
import { type CodexTurn, codexTurnNews, settleCodexModel } from "./codex-model.js";
import {
  defaultConfig,
  parseAppConfig,
  readConfigFile,
  type SpeechMode,
  saveDefaultAgent,
  saveVoicePick,
} from "./config.js";
import { ConfigError } from "./config-error.js";
import {
  type DoctorDependencies,
  defaultAgentStatus,
  defaultCliCommand,
  doctor,
} from "./doctor.js";
import { type ModelInstaller, modelInstallers } from "./models.js";
import type { Exec } from "./plugin.js";
import { hasKeySlot } from "./service-key.js";
import { applyStarters, starterRoutines } from "./starter-routines.js";

// `varys setup`: makes the folders and config.json, downloads the local models, offers starter
// routines and connects the user's agents (MCP server, skill, hooks), then runs the doctor. It is
// safe to run again: it keeps what is there and repairs what is stale.

export interface SetupOptions {
  /** How Varys hears and speaks, when typed (--local); a new config.json uses OpenAI's voices. */
  mode?: SpeechMode;
  /** The agent Varys starts, by its id, when typed (--agent). */
  agent?: string;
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
  exec?: Exec;
  agentStatus?: AgentCheck;
  skillSource?: string;
  /** How agents should run this CLI: the node binary and the entry point. */
  cliCommand?: string[];
  /** This copy of Varys, whose plugin Claude Code gets; by default, the one running. */
  packageRoot?: string;
  platform?: NodeJS.Platform;
  /** Builds the Mac's audio helper; by default, with the Mac's Swift compiler. */
  buildMacAudio?: BuildMacAudio;
  /** Builds the Windows audio helper; by default, with the C# compiler that comes with Windows. */
  buildWindowsAudio?: BuildWindowsAudio;
  /**
   * Tries one short Codex turn on the model Varys runs it on, and picks another the account
   * offers when it refuses that one; by default, with the real Codex.
   */
  settleCodex?: () => Promise<CodexTurn>;
  /**
   * Checks everything once setup is done, told what setup found out on its way; resolves with
   * the number of problems.
   */
  verify?: (found: Pick<DoctorDependencies, "codexTurn">) => Promise<number>;
}

export function parseSetupArgs(args: string[]): SetupOptions {
  const { values } = parseArgs({
    args,
    options: {
      local: { type: "boolean" },
      agent: { type: "string" },
      "skip-models": { type: "boolean", default: false },
      "skip-register": { type: "boolean", default: false },
    },
  });
  // "none": Varys starts no agent of its own, and the user's sessions use its tools.
  if (
    values.agent !== undefined &&
    values.agent !== noAgentId &&
    findAgentKind(values.agent) === undefined
  ) {
    const ids = [...builtInAgents.map((kind) => kind.id), noAgentId].map((id) => `"${id}"`);
    throw new UsageError(`--agent must be one of ${ids.join(", ")}`);
  }
  return {
    mode: values.local === true ? ("local" as const) : undefined,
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

  const config = await prepareHome(paths, options, say);
  // Built while the models download, so the first start doesn't wait for it.
  const platform = deps.platform ?? process.platform;
  const audioHelper = prepareAudioHelper(paths, config, {
    log: (line) => say(`  ${line}`),
    platform,
    buildMac: deps.buildMacAudio,
    buildWindows: deps.buildWindowsAudio,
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

  // A routine runs on Varys's own agent: with none, the starters would never run.
  if (parseAppConfig(config).agent.default !== noAgentId) await addStarterRoutines(paths, say);

  const userHome = deps.userHome ?? homedir();
  const status = deps.agentStatus ?? defaultAgentStatus(paths);
  const exec = deps.exec ?? defaultExec;
  const cli = deps.cliCommand ?? defaultCliCommand();
  const found = await findAgents({
    userHome,
    status,
    platform: deps.platform,
  });
  // The agents the user left out in the wizard stay out.
  const { leftOut } = parseAppConfig(config).agent;
  const ready: ConnectableAgent[] = [];
  for (const agent of found) {
    if (agent.ready && leftOut.includes(agent.id)) {
      say(`${agent.label}: left out, as you picked; \`varys setup\` in a terminal can add it.`);
    } else if (agent.ready) {
      ready.push(agent.id);
    } else if (agent.id === "claude-code" || agent.id === "codex") {
      // The others are optional, and most people have none of them.
      const why = agent.reason ?? "not available";
      // "Codex is not installed …", not "Codex: Codex is not installed …".
      say(`${why.startsWith(agent.label) ? why : `${agent.label}: ${why}`}; skipped.`);
    }
  }

  if (options.register) {
    const connected = await connectAgents({
      agents: ready,
      paths,
      env: deps.env,
      userHome,
      exec,
      cli,
      say,
      skillSource: deps.skillSource,
      packageRoot: deps.packageRoot,
      platform: deps.platform,
    });
    problems += connected.problems;
    if (ready.includes("claude-code")) {
      say("  Restart open Claude Code sessions (quit and reopen the desktop app) to load it.");
    }
  }

  // Signed in isn't enough: the account may refuse the model Codex runs on.
  let codexTurn: CodexTurn | undefined;
  if (ready.includes("codex")) {
    say("Trying one short Codex turn, to check the model it runs on…");
    codexTurn = await (
      deps.settleCodex ?? (() => settleCodexModel({ paths, env: deps.env, userHome }))
    )();
    const news = codexTurnNews(codexTurn);
    if (news !== undefined) say(`  ${news}`);
  }

  const helper = await audioHelper;
  if (helper !== undefined) say(audioHelperLine(helper, platform));

  say("");
  say("Checking everything…");
  const learned = defined({ codexTurn });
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
        ...learned,
      }))
  )(learned);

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
export type BuildWindowsAudio = typeof buildWindowsAudio;

/** How setup left the computer's audio helper: built, or why not. */
export type AudioHelperResult = { ok: true; path: string } | { ok: false; reason: string };

/**
 * Builds the small program through which Varys hears and speaks with the computer's own
 * microphone and speakers, so that `varys start` doesn't stop for it: on a Mac with its Swift
 * compiler, on Windows with the C# compiler that comes with it. Neither needs a download or
 * signing. Resolves with undefined when there is nothing to build: Linux, which needs no helper,
 * or the computer's own audio turned off in config.json.
 */
export async function prepareAudioHelper(
  paths: VarysPaths,
  config: unknown,
  options: {
    log: (line: string) => void;
    platform: NodeJS.Platform;
    buildMac?: BuildMacAudio | undefined;
    buildWindows?: BuildWindowsAudio | undefined;
  },
): Promise<AudioHelperResult | undefined> {
  const settings = recordOrEmpty(config);
  const build =
    options.platform === "darwin" && settings.macAudio !== false
      ? (options.buildMac ?? buildMacAudio)
      : options.platform === "win32" && settings.computerAudio !== false
        ? (options.buildWindows ?? buildWindowsAudio)
        : undefined;
  if (build === undefined) return undefined;
  try {
    const built = await build(join(paths.home, "bin"), options.log);
    return built.ok ? { ok: true, path: built.path } : { ok: false, reason: built.reason };
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  }
}

function audioHelperLine(result: AudioHelperResult, platform: NodeJS.Platform): string {
  const [name, own] =
    platform === "darwin"
      ? ["Mac audio", "the Mac's own"]
      : ["Computer audio", "this computer's own"];
  return result.ok
    ? `${name}: ready. Varys hears and speaks through ${own} microphone and speakers.`
    : `${name}: not built (${result.reason}). Until it is, Varys hears and speaks through ` +
        "the console page in Chrome; the next `varys start` tries again.";
}

/**
 * Makes ~/.varys and the general folder, and writes config.json if there is none, with an empty
 * key slot for OpenAI's voices. In a config.json that is there, it changes only what was picked:
 * `varys setup --local` switches the voices, `--agent` Varys's own agent. Resolves with the
 * config as it now is.
 *
 * A config.json that can't be read stops it before it changes anything: adding to a file it
 * doesn't understand could lose the user's settings.
 */
export async function prepareHome(
  paths: VarysPaths,
  picks: Pick<SetupOptions, "mode" | "agent">,
  say: (line: string) => void,
): Promise<Record<string, unknown>> {
  await checkExistingConfig(paths.config);
  await mkdir(paths.home, { recursive: true, mode: 0o700 });
  // Keys, logs and what Varys heard live in there. A folder made before, e.g. by npm or the
  // installer, kept the usual mode, which lets other accounts on the computer look inside.
  await chmod(paths.home, 0o700);
  await mkdir(paths.routines, { recursive: true });
  await ensureAgentWorkspace(paths);
  say(`Varys folder: ${paths.home}`);
  say(`Your routines, profile and Varys's instructions: ${paths.agent}`);

  if (await exists(paths.config)) {
    say("Kept the existing config.json.");
    if (picks.mode === "local") {
      await saveVoicePick(paths.config, { textToSpeech: "kokoro", speechToText: "parakeet" });
      say("Switched to local voices, which run on this computer.");
    }
    if (picks.agent !== undefined) {
      await saveDefaultAgent(paths.config, picks.agent);
      say(`Varys's own agent is now ${picks.agent}.`);
    }
  } else {
    const mode = picks.mode ?? "openai";
    await writeConfig(paths.config, defaultConfig(mode, picks.agent ?? defaultAgentId));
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

/**
 * Adds the starter routines that are on by default, while there are no routines yet: setup
 * without questions writes nothing else the user didn't ask for.
 */
export async function addStarterRoutines(paths: VarysPaths, say: (line: string) => void) {
  const routines = (await readdir(paths.routines)).filter((file) => file.endsWith(".md"));
  if (routines.length > 0) return;
  const defaults = starterRoutines.filter((starter) => starter.byDefault);
  await applyStarters(
    paths.routines,
    defaults.map((starter) => starter.name),
  );
  for (const starter of defaults) {
    say(`Added the routine "${starter.label}" (routines/${starter.name}.md).`);
  }
}
