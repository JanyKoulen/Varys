import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkCodexModel, codexVersionIn } from "../agents/codex-models.js";
import type { AgentKind } from "../agents/kind.js";
import {
  agentKinds,
  agentLabel,
  builtInAgents,
  defaultAgentId,
  findAgentKind,
  noAgentId,
} from "../agents/kinds.js";
import {
  appRunningVarys,
  checkMicrophone,
  checkPermission,
  type MacPermission,
  type MicrophoneAccess,
  macPermissions,
  switchAdvice,
} from "../agents/mac-access.js";
import { runCommand } from "../agents/process.js";
import { inboxAnswers } from "../agents/session-inbox.js";
import type {
  AgentsResponse,
  PlacesResponse,
  SensorsResponse,
} from "../control/control-protocol.js";
import { defined } from "../core/defined.js";
import { exists } from "../core/files.js";
import type { Output } from "../core/output.js";
import type { VarysPaths } from "../core/paths.js";
import { traceFilePath } from "../core/trace-file.js";
import { errorMessage, recordOrEmpty } from "../core/unknown.js";
import { listed } from "../core/words.js";
import { profileFileName, profileMaxChars } from "../memory/profile.js";
import { loadRoutines } from "../routines/load.js";
import { parseVisionConfig } from "../vision/config.js";
import { faceFileName, faceProgress } from "../vision/your-face.js";
import { parseVoiceConfig, pickedKeys } from "../voice/config.js";
import type { ProviderKey } from "../voice/provider.js";
import { voiceFileName, voiceProgress } from "../voice/your-voice.js";
import type { AgentCheck, ConnectableAgent } from "./agents.js";
import { type CodexTurn, codexTooOldProblem, codexTurnProblem } from "./codex-model.js";
import { codexUpdateCommand } from "./codex-update.js";
import { parseAppConfig, readConfigFile } from "./config.js";
import { hookLocations, hookStatus, varysEntryIn } from "./hooks.js";
import { checkServiceKey, type KeyCheck } from "./key-check.js";
import { modelInstallers } from "./models.js";
import { moreAgentStatus } from "./more-agents.js";
import {
  type ClaudePluginState,
  claudePluginId,
  packageRoot,
  parsePluginList,
  pluginFolder,
  sameFolder,
} from "./plugin.js";
import { lastingPath } from "./repair-paths.js";
import {
  describeServiceKeySource,
  isPlaceholderKey,
  placeholderWarning,
  readServiceKey,
} from "./service-key.js";

// `varys doctor`: checks every piece Varys needs (config.json, the agents and their hooks, keys,
// models, routines, the profile, what Varys has learned of the user's voice and face, a running
// Varys and its devices, and on a Mac the microphone and the permissions Varys's chats use) and
// prints a plain fix for each one that's wrong. It changes nothing.

export type AgentName = "claude-code" | "codex";

/** How far Varys got learning the user's voice or face. */
export interface Learned {
  samples: number;
  needed: number;
  ready: boolean;
}

export interface DoctorDependencies {
  paths: VarysPaths;
  output: Output;
  env: NodeJS.ProcessEnv;
  userHome?: string;
  /** Runs an agent CLI command and resolves with its exit code and output. */
  run?: (command: string, args: string[]) => Promise<{ code: number | null; stdout: string }>;
  agentStatus?: AgentCheck;
  /** How agents should run this CLI: the node binary and the entry point. */
  cliCommand?: string[];
  /** Asks a service whether a key works; by default, with the free request its key names. */
  checkKey?: (service: ProviderKey, key: string) => Promise<KeyCheck>;
  /** Devices from the running Varys; rejects when it isn't running. */
  sensors?: () => Promise<SensorsResponse["devices"]>;
  /** The places and the device each uses per role, from the running Varys. */
  places?: () => Promise<PlacesResponse["places"]>;
  /** The sessions the running Varys knows. */
  agents?: () => Promise<AgentsResponse["agents"]>;
  /** Whether a session's inbox takes connections; nothing is written to it. */
  probeInbox?: (socket: string) => Promise<boolean>;
  /** How far Varys got learning the user's voice and face; by default, from their files. */
  learned?: () => Promise<Record<"voice" | "face", Learned>>;
  /** This copy of Varys, whose plugin Claude Code should have; by default, the one running. */
  packageRoot?: string;
  /** The system whose agents are checked: OpenCode has Varys's plugin everywhere but Windows. */
  platform?: NodeJS.Platform;
  /** Each local model and whether it is installed; by default, read from the models folder. */
  models?: (
    config: unknown,
  ) => Promise<{ label: string; installed: boolean; background?: boolean }[]>;
  now?: () => Date;
  /** Whether a Mac permission switch is on for the app Varys runs in; macOS's own by default. */
  macSwitch?: (id: MacPermission["id"]) => Promise<boolean | undefined>;
  /** Whether the app Varys runs in may use the microphone; macOS's own answer by default. */
  macMicrophone?: () => Promise<MicrophoneAccess | undefined>;
  /** What the test turn setup just tried in Codex said; doctor alone tries none. */
  codexTurn?: CodexTurn;
}

/** The first Claude Code with cross-session messaging, which Varys delivers the user's words by. */
const messagingVersion = [2, 1, 224];

function atLeast(version: string, minimum: readonly number[]): boolean {
  const parts = version.split(".").map(Number);
  for (const [index, wanted] of minimum.entries()) {
    const part = parts[index] ?? 0;
    if (part !== wanted) return part > wanted;
  }
  return true;
}

/**
 * The command that runs this copy of Varys, as setup writes it into agents' settings: by the
 * paths Homebrew keeps across updates where it can, so updating Node or Varys doesn't break it.
 */
export function defaultCliCommand(): string[] {
  return [
    lastingPath(process.execPath),
    lastingPath(fileURLToPath(new URL("../cli/main.js", import.meta.url))),
  ];
}

export function defaultAgentStatus(
  paths: Pick<VarysPaths, "agent">,
  kinds: readonly AgentKind[] = builtInAgents,
) {
  return async (name: string) => {
    const kind = findAgentKind(name, kinds);
    if (kind === undefined) return { ok: false, reason: `Varys doesn't know an agent "${name}"` };
    return kind.create({ cwd: paths.agent, cli: defaultCliCommand(), settings: {} }).available();
  };
}

function defaultRun(command: string, args: string[]) {
  return runCommand(command, args, { cwd: homedir(), env: process.env, timeoutMs: 30_000 }).then(
    (result) => ({
      code: result.spawnError === undefined ? result.exitCode : null,
      stdout: result.stdout,
    }),
  );
}

const commands = { "claude-code": "claude", codex: "codex" } as const;
const reconnect = "run `varys setup --skip-models`";

/** Auto mode is listed among `--permission-mode`'s choices; undefined when help says nothing. */
export function supportsAutoMode(help: string): boolean | undefined {
  const start = help.indexOf("--permission-mode");
  if (start === -1) return undefined;
  // The option's text runs, wrapped over several lines, until the next option.
  const rest = help.slice(start + 1);
  const next = rest.search(/\n\s*-/);
  return /"auto"/.test(next === -1 ? rest : rest.slice(0, next));
}

/**
 * Checks every piece Varys needs and prints a plain fix for each one that's wrong. Changes
 * nothing, so it's safe to run any time. Resolves with the number of problems.
 */
export async function doctor(deps: DoctorDependencies): Promise<number> {
  const { paths, output } = deps;
  const report = createReport(output);
  if (!(await exists(paths.config))) {
    report.problem(`Varys isn't set up in ${paths.home}.`, "run `varys setup`.");
    return report.problems();
  }
  const cli = deps.cliCommand ?? defaultCliCommand();
  const settings = await checkConfig(paths.config, report, {
    env: deps.env,
    modelsDir: paths.models,
  });
  const agents = await checkAgents(deps, settings, cli, report);
  await checkHooks(deps, agents, cli, report);
  checkSpokenApprovals(settings.config, report);
  await checkKeys(deps, settings.config, report);
  await checkModels(deps, settings.config, report);
  await checkRoutines(paths, settings, report);
  await checkProfile(paths, report);
  await checkLearned(deps, settings.config, report);
  await checkRunningVarys(deps, report);
  await checkMacMicrophone(deps, settings.config, report);
  await checkMacSwitches(deps, report);

  const problems = report.problems();
  output.out(
    problems === 0
      ? "Everything looks good."
      : `${problems} problem${problems === 1 ? "" : "s"} to fix; see the ! lines.`,
  );
  return problems;
}

/** How each check reports: a ✓ for what works, a note, or a problem with its fix. */
interface Report {
  pass: (text: string) => void;
  note: (text: string) => void;
  problem: (text: string, fix: string) => void;
}

function createReport(output: Output): Report & { problems: () => number } {
  let problems = 0;
  return {
    pass: (text) => output.out(`✓ ${text}`),
    note: (text) => output.out(`- ${text}`),
    problem: (text, fix) => {
      problems += 1;
      output.err(`! ${text}`);
      output.err(`  Fix: ${fix}`);
    },
    problems: () => problems,
  };
}

/** What config.json says, as far as the checks after it need; the defaults when it is broken. */
interface Settings {
  config: unknown;
  defaultAgent: string;
  /** The model each built-in agent runs on, when config.json picks one. */
  models: Record<string, string | undefined>;
  kinds: readonly AgentKind[];
  /** The user's agents that don't get Varys, as they picked in setup. */
  leftOut: readonly ConnectableAgent[];
}

async function checkConfig(
  path: string,
  { pass, problem, note }: Report,
  voice: Parameters<typeof parseVoiceConfig>[1],
): Promise<Settings> {
  try {
    const config = await readConfigFile(path);
    const ignored: string[] = [];
    const agents = parseAppConfig(config, (setting) => ignored.push(setting)).agent;
    try {
      parseVisionConfig(recordOrEmpty(config).vision ?? {}, (setting) =>
        ignored.push(`vision.${setting}`),
      );
    } catch {
      // `varys start` reads the vision settings on their own and says what is wrong there.
    }
    for (const setting of ignored) {
      note(
        `config.json has a setting Varys doesn't know, so it leaves it out: ${setting}. Check its spelling, or remove it.`,
      );
    }
    // `varys start` reads the voice settings on their own and turns only the voice off.
    try {
      parseVoiceConfig(config, voice);
      pass(`Config: ${path}`);
    } catch (error) {
      problem(`Voice is off: ${errorMessage(error)}`, `correct ${path}.`);
    }
    return {
      config,
      defaultAgent: agents.default,
      kinds: agentKinds(agents.custom),
      leftOut: agents.leftOut,
      models: Object.fromEntries(
        Object.entries(agents.settings).map(([id, settings]) => [id, settings.model]),
      ),
    };
  } catch (error) {
    problem(errorMessage(error), `correct ${path}, or move it away and run \`varys setup\`.`);
    return {
      config: {},
      defaultAgent: defaultAgentId,
      models: {},
      kinds: builtInAgents,
      leftOut: [],
    };
  }
}

/** The agents that are installed and signed in, and Claude Code's Varys plugin if it has one. */
interface Agents {
  ready: ReadonlySet<AgentName>;
  /** It brings the tools, the hooks and the skill in one piece. */
  plugin: ClaudePluginState | undefined;
  leftOut: readonly ConnectableAgent[];
}

/**
 * The agent Varys starts, and Claude Code and Codex: each installed, signed in and connected to
 * this copy of Varys, by the plugin or by the MCP server.
 */
async function checkAgents(
  deps: DoctorDependencies,
  { defaultAgent, kinds, leftOut, models }: Settings,
  cli: readonly string[],
  report: Report,
): Promise<Agents> {
  const { pass, note, problem } = report;
  const { paths } = deps;
  const run = deps.run ?? defaultRun;
  const status = deps.agentStatus ?? defaultAgentStatus(paths, kinds);

  if (defaultAgent === noAgentId) {
    pass('No agent of its own (agent.default is "none"): your sessions use Varys\'s tools');
  }
  // An agent the user added in config.json: Varys only runs it, so being ready is all to check.
  const added = findAgentKind(defaultAgent, kinds);
  if (added !== undefined && !builtInAgents.includes(added)) {
    const available = await status(added.id);
    if (available.ok) pass(`${added.label}: ready`);
    else {
      problem(
        `${added.label}: ${available.reason ?? "not available"}`,
        `check agent.custom.${added.id} in ${paths.config}.`,
      );
    }
  }

  const ready = new Set<AgentName>();
  const root = deps.packageRoot ?? packageRoot();
  let plugin: ClaudePluginState | undefined;
  for (const name of ["claude-code", "codex"] as const) {
    const label = agentLabel(name);
    const available = await status(name);
    if (!available.ok) {
      const why = available.reason ?? "not available";
      // "Claude Code is not logged in", not "Claude Code: Claude Code is not logged in".
      const reason = why.startsWith(label) ? why : `${label}: ${why}`;
      if (name === defaultAgent) {
        problem(reason, agentFix(name, available.installed === true));
      } else {
        note(`${reason} (optional)`);
      }
      continue;
    }
    if (name === "claude-code") {
      await checkClaudeCodeVersion(run, report);
    } else {
      await checkCodexSignIn(deps, models.codex, report);
    }
    if (leftOut.includes(name)) {
      note(leftOutWords(label));
      continue;
    }
    ready.add(name);

    const registered = await run(commands[name], ["mcp", "get", "varys"]);
    if (name === "claude-code") {
      plugin = await checkClaudePlugin(run, root, registered.code === 0, report);
      if (plugin !== undefined) continue;
    }
    if (registered.code !== 0) {
      problem(`The varys MCP server isn't registered with ${label}.`, `${reconnect}.`);
    } else if (!registered.stdout.includes(cli.at(-1) ?? "")) {
      problem(
        `${label}'s varys MCP server runs ${elsewhere(varysEntryIn(registered.stdout), cli)}.`,
        `${reconnect} to point it here.`,
      );
    } else {
      pass(`${label} has the varys MCP server`);
      // Set up before Varys gave Codex longer per tool call: a watch there stops at a minute.
      if (name === "codex" && !registered.stdout.includes("--tool-timeout")) {
        note(`Codex gives Varys's tools a minute, so a longer watch is cut short: ${reconnect}.`);
      }
    }
  }
  return { ready, plugin, leftOut };
}

/**
 * Codex is signed in, and offers the model config.json picks for it, if any, and is new enough
 * to run it: otherwise every run fails. Said only when Codex's catalog for the account says so,
 * or when the test turn setup tried was refused.
 */
async function checkCodexSignIn(
  deps: DoctorDependencies,
  model: string | undefined,
  { pass, note, problem }: Report,
): Promise<void> {
  const label = agentLabel("codex");
  const config = deps.paths.config;
  const turn = deps.codexTurn;
  const turned = turn === undefined ? undefined : codexTurnProblem(turn, config);
  if (turned !== undefined) {
    problem(turned.text, turned.fix);
    return;
  }
  const run = deps.run ?? defaultRun;
  const cache = join(
    dirname(hookLocations(deps.env, deps.userHome ?? homedir()).codexConfig),
    "models_cache.json",
  );
  const codex = (args: string[]) => run("codex", args);
  const version =
    model === undefined ? undefined : codexVersionIn((await codex(["--version"])).stdout);
  const check =
    model === undefined ? undefined : await checkCodexModel(model, codex, cache, version);
  if (check?.offered === true && check.needs !== undefined) {
    const command = await codexUpdateCommand(deps.env);
    const tooOld = codexTooOldProblem(defined({ version, needs: check.needs, command }), model);
    problem(tooOld.text, tooOld.fix);
    return;
  }
  if (check === undefined || check.offered) {
    const answered = turn?.kind === "answered" || turn?.kind === "switched";
    pass(`${label}: signed in${answered ? " and answering" : ""}`);
    if (turn?.kind === "untested") {
      note(`Codex didn't finish a test turn (${turn.why}), so Varys couldn't check its model.`);
    }
    return;
  }
  const others = check.instead.slice(0, 3);
  problem(
    `${label} doesn't offer the model ${model} that Varys's config.json sets for it, so Varys's Codex runs fail.`,
    `set agent.codex.model in ${config} to one it offers${others.length > 0 ? `, such as ${listed(others, "or")},` : ""} or remove it to use Codex's default.`,
  );
}

/** Claude Code is new enough to take messages and to run spoken requests in auto mode. */
async function checkClaudeCodeVersion(
  run: NonNullable<DoctorDependencies["run"]>,
  { pass, problem }: Report,
): Promise<void> {
  const label = agentLabel("claude-code");
  const version = /\d+\.\d+\.\d+/.exec((await run("claude", ["--version"])).stdout)?.[0];
  const auto = supportsAutoMode((await run("claude", ["--help"])).stdout);
  const named = version === undefined ? label : `${label} ${version}`;
  if (version !== undefined && !atLeast(version, messagingVersion)) {
    problem(
      `${named} can't take messages, so Varys can't pass your words to its sessions.`,
      `update it to ${messagingVersion.join(".")} or later with \`claude update\`.`,
    );
  }
  if (auto === false) {
    problem(
      `${named} has no auto mode, which spoken requests run in.`,
      "update it with `claude update`.",
    );
  } else {
    pass(`${named}: signed in${auto ? ", auto mode available" : ""}`);
  }
}

/** Where a piece runs from when it isn't this copy of Varys. */
function elsewhere(entry: string | undefined, cli: readonly string[]): string {
  return `${entry ?? "another copy of Varys"}, not this copy (${cli.at(-1)})`;
}

/**
 * The hooks that tell Varys what agents' sessions do: Claude Code's, unless the plugin brings
 * them, and Codex's notify program. Each up to date and pointing at this copy of Varys.
 */
async function checkHooks(
  deps: DoctorDependencies,
  { ready, plugin, leftOut }: Agents,
  cli: readonly string[],
  { pass, note, problem }: Report,
): Promise<void> {
  const locations = hookLocations(deps.env, deps.userHome ?? homedir());
  const hooks = await hookStatus(locations, cli);
  const hookFix = "run `varys hooks install`.";
  if (plugin !== undefined && hooks.claude) {
    problem(
      `Claude Code also has the hooks an earlier setup put in ${locations.claudeSettings}, so each runs twice.`,
      `${reconnect} to take them out.`,
    );
  }
  // Hooks go into each agent's own config folder, so there is nothing to check without one.
  if (
    ready.has("claude-code") &&
    plugin === undefined &&
    (await exists(dirname(locations.claudeSettings)))
  ) {
    if (hooks.claudeUnreadable !== undefined) {
      problem(
        `Varys can't read ${locations.claudeSettings} (${hooks.claudeUnreadable}), so it can't check Claude Code's hooks.`,
        `make it plain JSON again, then ${hookFix}`,
      );
    } else if (!hooks.claude) {
      problem(
        "Claude Code's hooks aren't installed, so Varys can't tell you when it finishes.",
        hookFix,
      );
    } else if (!hooks.claudeCurrent && hooks.claudeRuns === undefined) {
      // Installed by an earlier version of Varys, before some of the hooks existed.
      const missing = hooks.claudeMissing ?? [];
      const stoppedSteps = ["PermissionDenied", "PreToolUse"];
      const effects = [
        ...(missing.includes("PermissionRequest")
          ? ["permission prompts aren't asked out loud"]
          : []),
        ...(missing.some((event) => stoppedSteps.includes(event))
          ? ["a step auto mode stopped isn't asked out loud"]
          : []),
        ...(missing.some((event) => event !== "PermissionRequest" && !stoppedSteps.includes(event))
          ? ["Varys can't follow every session or pass it your words"]
          : []),
      ];
      problem(
        `Claude Code's hooks are out of date${effects.length === 0 ? "" : `: ${effects.join(", and ")}`}.`,
        "run `varys hooks install`, then restart open sessions (quit and reopen the desktop app).",
      );
    } else if (!hooks.claudeCurrent) {
      problem(`Claude Code's hooks run ${elsewhere(hooks.claudeRuns, cli)}.`, hookFix);
    } else {
      pass("Claude Code hooks installed");
    }
  }
  if (ready.has("codex") && (await exists(dirname(locations.codexConfig)))) {
    if (hooks.codexTaken !== undefined) {
      // Codex allows one notify program; the user's stays, and a Stop hook tells Varys instead.
      note(
        `Codex keeps your own notify program (${hooks.codexTaken}); Varys hears when a Codex ` +
          "turn ends from its hook instead.",
      );
    } else if (!hooks.codex) {
      problem("Codex's notification isn't installed.", hookFix);
    } else if (!hooks.codexCurrent) {
      problem(`Codex's notification runs ${elsewhere(hooks.codexRuns, cli)}.`, hookFix);
    } else {
      pass("Codex notification installed");
    }
    if (hooks.codexHooksUnreadable !== undefined) {
      problem(
        `Varys can't read ${locations.codexHooks} (${hooks.codexHooksUnreadable}), so it can't check Codex's hooks.`,
        `make it plain JSON again, then ${hookFix}`,
      );
    } else if (!hooks.codexHooks) {
      problem(
        "Codex's hooks aren't installed, so Varys doesn't see a Codex session until its first turn ends.",
        hookFix,
      );
    } else if (hooks.codexHooksCurrent !== true) {
      problem("Codex's hooks are out of date or run another copy of Varys.", hookFix);
    } else {
      pass("Codex hooks installed (Codex runs them once you trust them in /hooks)");
    }
  }
  await checkMoreAgents(deps, cli, hooks.claude, leftOut, { pass, note, problem });
}

/** Says when risky steps aren't asked out loud, as the user chose in setup. */
function checkSpokenApprovals(config: unknown, { note }: Report): void {
  try {
    if (!parseAppConfig(config).conversation.spokenApprovals) {
      note(
        "Varys doesn't ask out loud before a chat does something risky (conversation.spokenApprovals in config.json).",
      );
    }
  } catch {
    // A broken config was reported above.
  }
}

/** Said of an agent the user left out, which isn't missing anything. */
function leftOutWords(label: string): string {
  return `${label} doesn't get Varys, as you picked in setup; \`varys setup\` can add it.`;
}

const moreAgentNames = { "gemini-cli": "Gemini CLI", cursor: "Cursor", opencode: "OpenCode" };

/** Gemini CLI, Cursor and OpenCode, where they are installed: Varys's tools and session reports. */
async function checkMoreAgents(
  deps: DoctorDependencies,
  cli: readonly string[],
  cursorRunsClaudeHooks: boolean,
  leftOut: readonly ConnectableAgent[],
  { pass, note, problem }: Report,
): Promise<void> {
  const statuses = await moreAgentStatus({
    userHome: deps.userHome ?? homedir(),
    cli,
    cursorRunsClaudeHooks,
    packageRoot: deps.packageRoot ?? packageRoot(),
    ...defined({ platform: deps.platform }),
  });
  for (const { agent, state, file } of statuses) {
    const name = moreAgentNames[agent];
    if (leftOut.includes(agent)) {
      note(leftOutWords(name));
      continue;
    }
    switch (state) {
      case "connected":
        pass(`${name} connected`);
        break;
      case "missing":
        note(
          `${name} isn't connected, so its sessions can't use Varys; \`varys hooks install\` connects it.`,
        );
        break;
      case "stale":
        problem(
          `${name}'s Varys settings in ${file} are out of date or run another copy of Varys.`,
          "run `varys hooks install`, then restart its open sessions.",
        );
        break;
      case "unreadable":
        note(`${file} isn't plain JSON, so Varys left ${name} alone and can't check it.`);
        break;
    }
  }
}

/** The key each picked voice service needs, each asked of its service without showing it. */
async function checkKeys(
  deps: DoctorDependencies,
  config: unknown,
  { pass, note, problem }: Report,
): Promise<void> {
  const keys = pickedKeys(config);
  for (const key of keys) {
    const found = readServiceKey(config, key, deps.env);
    if (found === undefined) {
      problem(
        `${key.title} needs an API key.`,
        `put your key between the quotes of "${key.service}": { "apiKey": "" } in ${deps.paths.config} ` +
          `(keys are at ${key.page}), or set ${key.env}, or run \`varys setup --local\` for voices ` +
          "that run on this computer.",
      );
      continue;
    }
    if (isPlaceholderKey(found.value)) {
      problem(placeholderWarning(key, found.source), "paste your real key.");
      continue;
    }
    const source = describeServiceKeySource(key, found.source);
    const checked = await (deps.checkKey ?? checkServiceKey)(key, found.value);
    if (checked.ok) {
      pass(`${key.title} key works (from ${source})`);
    } else if (checked.rejected) {
      problem(
        `${key.title} turned down the key in ${source} (${checked.detail}).`,
        `make a new key at ${key.page}.`,
      );
    } else {
      note(`Couldn't reach ${key.title} to check the key: ${checked.detail}`);
    }
  }
  if (keys.length === 0) {
    pass("Local voices: no OpenAI key needed");
  }
}

/** The local models setup downloads; those Varys fetches itself once it runs are a note. */
async function checkModels(
  deps: DoctorDependencies,
  config: unknown,
  { pass, note, problem }: Report,
): Promise<void> {
  const { paths } = deps;
  const localModels = await (deps.models ?? installedModels(paths))(config);
  const missing = localModels
    .filter((model) => !model.installed && model.background !== true)
    .map((model) => model.label);
  const later = localModels
    .filter((model) => !model.installed && model.background === true)
    .map((model) => model.label);
  if (later.length > 0) {
    note(`Downloaded in the background once Varys runs: ${later.join(", ")}.`);
  }
  if (missing.length > 0) {
    problem(
      `Missing ${missing.length === 1 ? "a local model" : "local models"}: ${missing.join(", ")}.`,
      "run `varys setup` again: it keeps your settings and downloads only what's missing.",
    );
  } else if (localModels.length > later.length) {
    pass(`Local models installed (${localModels.length - later.length})`);
  }
}

/** Every routine file reads, and each runs on an agent and can actually fire. */
async function checkRoutines(
  paths: VarysPaths,
  { defaultAgent, models }: Settings,
  { pass, note, problem }: Report,
): Promise<void> {
  const routines = await loadRoutines(paths.routines);
  const enabled = routines.routines.filter((routine) => routine.enabled);
  if (routines.problems.length > 0) {
    const count = routines.problems.length;
    problem(`${count} routine${count === 1 ? " has" : "s have"} problems.`, "run `varys check`.");
  } else {
    const count = routines.routines.length;
    const names = enabled.length === 0 ? "" : `: ${listed(enabled.map((each) => each.name))}`;
    pass(`${count} routine${count === 1 ? "" : "s"} OK${names}`);
  }
  // Which agent and model each runs on, one line for the routines that share them; then what
  // keeps a routine from running, or from being heard at once.
  const runsOn = new Map<string, string[]>();
  const notes: string[] = [];
  for (const routine of enabled) {
    const agent = routine.agent ?? defaultAgent;
    const file = join(paths.routines, `${routine.name}.md`);
    if (agent === noAgentId) {
      notes.push(
        `Routine ${routine.name} never runs: it names no agent, and Varys starts none. Give it an ` +
          "`agent:` line, or set agent.default in config.json.",
      );
      continue;
    }
    const model = routine.model ?? models[agent as AgentName] ?? "its default model";
    const on = `${agentLabel(agent)} on ${model}`;
    runsOn.set(on, [...(runsOn.get(on) ?? []), routine.name]);
    if (routine.trigger.on === "user_said" && routine.trigger.phrases === undefined) {
      notes.push(
        `Routine ${routine.name} never runs: conversations answer what you say now. Delete ` +
          `${file}, or give it \`phrases\` to run on.`,
      );
    }
    if (routine.trigger.on === "person_entered" && routine.greeting === undefined) {
      notes.push(
        `Tip: ${routine.name} says nothing until its agent finishes. To be greeted the moment ` +
          `you walk in, add \`greeting: "Welcome back"\` to the top of ${file}.`,
      );
    }
  }
  for (const [on, names] of runsOn) {
    note(`${listed(names)} run${names.length === 1 ? "s" : ""} with ${on}`);
  }
  for (const line of notes) note(line);
}

/** The profile fits in what reaches the agent. */
async function checkProfile(paths: VarysPaths, { pass, problem }: Report): Promise<void> {
  const profile = join(paths.memory, profileFileName);
  const profileText = (await exists(profile)) ? (await readFile(profile, "utf8")).trim() : "";
  if (profileText.length > profileMaxChars) {
    problem(
      `The profile is ${profileText.length} characters; only the first ${profileMaxChars} reach the agent.`,
      `shorten ${profile}.`,
    );
  } else {
    pass(`Profile: ${profileText.length} of ${profileMaxChars} characters`);
  }
}

/** While Varys runs: the devices sending to it, its places, audio, cameras and sessions. */
async function checkRunningVarys(deps: DoctorDependencies, report: Report): Promise<void> {
  const { pass, note, problem } = report;
  let devices: SensorsResponse["devices"] | undefined;
  try {
    devices = await deps.sensors?.();
  } catch {
    devices = undefined;
  }
  if (devices === undefined) {
    note(
      "Varys isn't running. Run `varys doctor` while it runs to check the camera and microphone.",
    );
  } else {
    const consoleFix = "open the console, pick your devices and click Start camera and microphone.";
    const fixes = {
      camera: `run \`varys camera on\` for the computer's own camera, or ${consoleFix}`,
      microphone: consoleFix,
    };
    for (const sensor of ["camera", "microphone"] as const) {
      const on = devices.filter((device) => device[sensor]).map((device) => device.name);
      if (on.length === 0) {
        problem(`No ${sensor} is sending to Varys.`, fixes[sensor]);
      } else {
        pass(`${sensor === "camera" ? "Camera" : "Microphone"} on: ${on.join(", ")}`);
      }
    }
    await checkPlaces(deps, report);
    await checkAudio(deps, report);
    await checkCameras(deps, report);
    await checkInboxes(deps, report);
  }
}

/**
 * On a Mac, Varys hears through the Mac's own microphone, which macOS allows per app: the one
 * Varys runs in. Turned off there, Varys falls back to a browser tab and can't hear without it.
 */
async function checkMacMicrophone(
  deps: DoctorDependencies,
  config: unknown,
  { pass, problem }: Report,
) {
  if (recordOrEmpty(config).macAudio === false) return;
  const access = await (deps.macMicrophone ?? (() => checkMicrophone()))();
  if (access === "allowed") {
    pass("Mac Microphone: on, so Varys hears you through the Mac's own microphone");
  } else if (access === "denied") {
    problem(
      "Mac Microphone: off, so Varys can't hear you through the Mac's own microphone.",
      `${switchAdvice(appRunningVarys(deps.env), "Microphone")}, then start Varys again.`,
    );
  }
}

/**
 * What macOS lets Varys's chats do in other apps. Each is the user's choice, so one that is off
 * is a note with how to turn it on, not a problem.
 */
async function checkMacSwitches(deps: DoctorDependencies, { pass, note }: Report) {
  const check = deps.macSwitch ?? ((id: MacPermission["id"]) => checkPermission(id));
  for (const permission of macPermissions) {
    const on = await check(permission.id);
    if (on === true) pass(`Mac ${permission.title}: on, so Varys's chats can ${permission.gives}`);
    else if (on === false) {
      note(
        `Mac ${permission.title}: off, so Varys's chats can't ${permission.gives}; \`varys permissions\` turns it on.`,
      );
    }
  }
}

/** The local models setup installs, and whether each is there. */
function installedModels(paths: VarysPaths) {
  return async (config: unknown) => {
    const installers = await modelInstallers(config, paths);
    return Promise.all(
      installers.map(async (model) => ({
        label: model.label,
        installed: await model.installed(),
        background: model.background,
      })),
    );
  };
}

/**
 * Checks Claude Code's Varys plugin. Resolves with it, or undefined when there is none and
 * Claude Code may be connected the older way, piece by piece.
 */
async function checkClaudePlugin(
  run: NonNullable<DoctorDependencies["run"]>,
  root: string,
  oldServer: boolean,
  { pass, problem }: Report,
): Promise<ClaudePluginState | undefined> {
  const listed = await run("claude", ["plugin", "list", "--json"]);
  const plugin = listed.code === 0 ? parsePluginList(listed.stdout) : undefined;
  if (plugin === undefined) return undefined;
  const folder = pluginFolder(root);
  if (!plugin.enabled) {
    problem(
      "The Varys plugin is turned off in Claude Code.",
      `run \`claude plugin enable ${claudePluginId}\`.`,
    );
  } else if (plugin.errors.length > 0) {
    problem(
      `The Varys plugin doesn't load in Claude Code: ${plugin.errors.join("; ")}`,
      `${reconnect}.`,
    );
  } else if (!(await sameFolder(plugin.folder, folder))) {
    problem(
      `Claude Code's Varys plugin comes from ${plugin.folder ?? "another copy of Varys"}, not this copy (${folder}).`,
      `${reconnect} to point it here.`,
    );
  } else {
    pass("Claude Code has the Varys plugin: tools, hooks and skill");
  }
  if (oldServer) {
    problem(
      "Claude Code also has the varys MCP server an earlier setup added, so Varys's tools are there twice.",
      `${reconnect} to take it out.`,
    );
  }
  return plugin;
}

/**
 * How far Varys got learning the user's voice and face. Learning by chance can take days; a
 * lesson (`varys learn`) finishes either in seconds, so not knowing them yet is a note.
 */
async function checkLearned(deps: DoctorDependencies, config: unknown, { pass, note }: Report) {
  const { home } = deps.paths;
  const learned = await (
    deps.learned ??
    (async () => ({
      voice: await voiceProgress(join(home, voiceFileName)),
      face: await faceProgress(join(home, faceFileName)),
    }))
  )();
  let onlyYourVoice = true;
  let faces = true;
  try {
    onlyYourVoice = parseAppConfig(config).conversation.onlyYourVoice;
    faces = parseVisionConfig((config as { vision?: unknown }).vision ?? {}).faces.enabled;
  } catch {
    // A broken config was reported above.
  }
  const { voice, face } = learned;
  if (!onlyYourVoice) {
    note("Telling your voice from others is off (conversation.onlyYourVoice in config.json).");
  } else if (voice.ready) {
    pass(`Knows your voice (${voice.samples} samples)`);
  } else {
    note(
      `Doesn't know your voice yet (${voice.samples} of ${voice.needed}), so a TV or a guest can get its attention, and anyone nearby can answer its questions. ` +
        "While Varys runs, `varys learn voice` learns it from three sentences.",
    );
  }
  if (!faces) {
    note("Telling faces apart is off (vision.faces.enabled in config.json).");
  } else if (face.ready) {
    pass(`Knows your face (${face.samples} samples)`);
  } else {
    note(
      `Doesn't know your face yet (${face.samples} of ${face.needed}), so it can't tell you from others on camera. ` +
        "While Varys runs, `varys learn face` learns it from a few seconds at the camera.",
    );
  }
}

/** Each place hears through one microphone and speaks through one speaker; a camera is optional. */
async function checkPlaces(deps: DoctorDependencies, { pass, note, problem }: Report) {
  const places = await deps.places?.().catch(() => undefined);
  if (places === undefined) return;
  for (const place of places) {
    const parts = (["microphone", "camera", "speaker"] as const).map((role) => {
      const device = place.using[role];
      const how = place.chosen[role] === undefined ? " (automatic)" : "";
      return `${role} ${device === undefined ? "none" : `${device.name}${how}`}`;
    });
    const fix = `open the console and pick one under Microphone, camera and speaker, or run \`varys use <mic|camera|speaker> <device>\`.`;
    const missing = (["microphone", "speaker"] as const).filter((role) => !place.using[role]);
    if (missing.length > 0) {
      problem(`${place.name} has no ${missing.join(" or ")} to use.`, fix);
    } else {
      pass(`${place.name}: ${parts.join(", ")}`);
    }
    if (place.using.camera === undefined) {
      note(
        `${place.name} has no camera, so routines that watch for people coming and going don't fire there.`,
      );
    }
  }
}

/** Audio problems Varys logged today: calls that failed to start, and gaps in its speech. */
async function checkAudio(deps: DoctorDependencies, { pass, note, problem }: Report) {
  const today = traceFilePath(deps.paths.logs, (deps.now ?? (() => new Date()))());
  const lines = (await readFile(today, "utf8").catch(() => "")).split("\n");
  const started = lines.findLastIndex((line) => line.startsWith("==== Varys started"));
  const sinceStart = lines.slice(Math.max(started, 0));
  const macAudioOff = sinceStart.find((line) => line.includes("Mac audio is off"));
  if (macAudioOff !== undefined) {
    note(
      `${macAudioOff.trim().slice(0, 200)}. Varys is using another microphone and speaker, ` +
        "without the Mac's echo cancelling.",
    );
  }
  // The Mac helper says so when it can't hear what the Mac plays, or hears none of it.
  const macSound = sinceStart.find(
    (line) =>
      line.includes("can't hear what the Mac plays") ||
      line.includes("Varys hears none of it") ||
      line.includes("hearing what the Mac plays didn't build"),
  );
  if (macSound !== undefined) {
    note(
      `${macSound.trim().slice(0, 300)}. Music and videos playing on the Mac can reach what ` +
        "Varys hears; headphones keep them out.",
    );
  }
  const computerAudioOff = sinceStart.find((line) => line.includes("Computer audio is off"));
  if (computerAudioOff !== undefined) {
    note(
      `${computerAudioOff.trim().slice(0, 240)}. Varys hears and speaks through the console ` +
        "page or another device, which needs its browser tab kept open.",
    );
  }
  const computerAudioSilent = sinceStart.find((line) => line.includes("sends only silence"));
  if (computerAudioSilent !== undefined) {
    note(`${computerAudioSilent.trim().slice(0, 240)}.`);
  }
  const computerAudioStopping = sinceStart.findLast(
    (line) =>
      line.includes("Computer audio keeps stopping") || line.includes("Computer audio is back"),
  );
  if (computerAudioStopping?.includes("keeps stopping") === true) {
    note(
      `${computerAudioStopping.trim().slice(0, 240)}. Check that the microphone and speaker are ` +
        "plugged in and the sound system is running.",
    );
  }
  const failed = lines.filter((line) => line.includes("could not set up the audio call"));
  const gaps = lines.filter(
    (line) => line.includes("ran out of Varys's speech") || line.includes("lost Varys's audio"),
  );
  if (failed.length > 0) {
    problem(
      `An audio call to a device failed ${failed.length} time${failed.length === 1 ? "" : "s"} today.`,
      "on macOS, allow node to accept incoming network connections when asked (System " +
        "Settings › Network › Firewall), and keep phones on the same Wi-Fi.",
    );
  }
  if (gaps.length > 0) {
    note(
      `Varys's speech broke up ${gaps.length} time${gaps.length === 1 ? "" : "s"} today; ` +
        "`varys trace --all` shows where. A weak Wi-Fi signal is the usual cause.",
    );
  }
  if (failed.length === 0 && gaps.length === 0) pass("Audio: no failed calls or dropouts today");
}

/**
 * Cameras Varys reads by address, and programs that are a device's microphone or camera, say
 * when they send nothing, and when they are back.
 */
async function checkCameras(deps: DoctorDependencies, { note }: Report) {
  const today = traceFilePath(deps.paths.logs, (deps.now ?? (() => new Date()))());
  const lines = (await readFile(today, "utf8").catch(() => "")).split("\n");
  const started = lines.findLastIndex((line) => line.startsWith("==== Varys started"));
  const last = new Map<string, string>();
  for (const line of lines.slice(Math.max(started, 0))) {
    const said =
      /server: (.+?): (no picture|lost the picture|Varys reads this camera with ffmpeg|camera on|the picture is back)/.exec(
        line,
      );
    if (said?.[1] !== undefined) last.set(said[1], line.slice(line.indexOf(said[1])).trim());
    const program =
      /server: (.+?): (?:no (microphone|camera) \(|lost its (microphone|camera) |(microphone|camera) on$|the (microphone|camera) is back|.+ isn't installed, or isn't on the PATH)/.exec(
        line,
      );
    if (program?.[1] !== undefined) {
      const what = program[2] ?? program[3] ?? program[4] ?? program[5] ?? "program";
      last.set(`${program[1]} ${what}`, line.slice(line.indexOf(program[1])).trim());
    }
  }
  for (const line of last.values()) {
    if (
      /: (no (microphone|camera) \(|lost its (microphone|camera) |\S+ isn't installed, or isn't on the PATH)/.test(
        line,
      )
    ) {
      note(
        `${line.slice(0, 240)}. Check its settings with \`varys devices\`, and run its program ` +
          "(a camera's microphone: ffmpeg) in a terminal to see what it says.",
      );
      continue;
    }
    if (line.includes("with ffmpeg")) {
      note(
        `${line.slice(0, 240)} (\`sudo apt install ffmpeg\` on Debian, Ubuntu or Raspberry Pi OS).`,
      );
    } else if (line.includes("no picture") || line.includes("lost the picture")) {
      note(
        `${line.slice(0, 240)}. Check the camera's address, user name and password in ` +
          "`cameras` in config.json, and that the camera is on the same network.",
      );
    }
  }
}

/** Every open Claude Code session can take the user's words, checked without sending any. */
async function checkInboxes(deps: DoctorDependencies, { pass, note }: Report) {
  const agents = await deps.agents?.().catch(() => undefined);
  if (agents === undefined) return;
  const open = agents.filter(
    (agent) => agent.state !== "ended" && agent.harness !== "codex" && agent.sessionId,
  );
  if (open.length === 0) {
    note(
      "No Claude Code session is open to check. To check that sessions take your words, open " +
        "one, send it a prompt and run `varys doctor` again.",
    );
    return;
  }
  const probe = deps.probeInbox ?? inboxAnswers;
  const reachable: string[] = [];
  for (const agent of open) {
    if (agent.socket === undefined) {
      note(
        `${agent.name} can't take messages. Restart it after \`varys hooks install\`; if it still ` +
          "can't, update Claude Code with `claude update`.",
      );
    } else if (await probe(agent.socket)) {
      reachable.push(agent.name);
    } else {
      note(`${agent.name} doesn't answer; the session may have closed.`);
    }
  }
  if (reachable.length > 0) pass(`Sessions that take your words: ${reachable.join(", ")}`);
}

/** What to do about a built-in agent that isn't ready: install it, or only sign in. */
function agentFix(name: "claude-code" | "codex", installed: boolean): string {
  if (name === "codex")
    return installed ? "run `codex login`." : "install Codex and run `codex login`.";
  return installed
    ? "run `claude` once and log in."
    : "install Claude Code from https://code.claude.com, run `claude` once and log in.";
}
