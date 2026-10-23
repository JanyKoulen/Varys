import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClaudeCodeAgent } from "../agents/claude-code.js";
import { createCodexAgent } from "../agents/codex.js";
import { runCommand } from "../agents/process.js";
import type { VarysPaths } from "../core/paths.js";
import { loadRoutines } from "../routines/load.js";
import { profileFileName, profileMaxChars } from "../routines/profile.js";
import type { Output } from "./commands.js";
import { parseAppConfig, readConfigFile, usesOpenAI } from "./config.js";
import type { SensorsResponse } from "./control-protocol.js";
import { codexNotifyLine, hookLocations, hookStatus, varysEntryIn } from "./hooks.js";
import { shellRcFile, withoutOldAlias } from "./old-alias.js";
import { checkOpenAIKey, type KeyCheck } from "./openai-check.js";
import { describeKeySource, findOpenAIKey, placeholderWarning } from "./openai-key.js";

export type AgentName = "claude-code" | "codex";

export interface DoctorDependencies {
  paths: VarysPaths;
  output: Output;
  env: NodeJS.ProcessEnv;
  userHome?: string;
  platform?: NodeJS.Platform;
  /** Runs an agent CLI command and resolves with its exit code and output. */
  run?: (command: string, args: string[]) => Promise<{ code: number | null; stdout: string }>;
  agentStatus?: (name: AgentName) => Promise<{ ok: boolean; reason?: string }>;
  /** How agents should run this CLI: the node binary and the entry point. */
  cliCommand?: string[];
  checkKey?: (key: string) => Promise<KeyCheck>;
  /** Devices from the running Varys; rejects when it isn't running. */
  sensors?: () => Promise<SensorsResponse["devices"]>;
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

export function defaultCliCommand(): string[] {
  return [process.execPath, fileURLToPath(new URL("./main.js", import.meta.url))];
}

export function defaultAgentStatus(paths: Pick<VarysPaths, "agent">) {
  return (name: AgentName) =>
    (name === "codex"
      ? createCodexAgent({ cwd: paths.agent })
      : createClaudeCodeAgent({ cwd: paths.agent })
    ).available();
}

function defaultRun(command: string, args: string[]) {
  return runCommand(command, args, { cwd: homedir(), env: process.env, timeoutMs: 30_000 }).then(
    (result) => ({
      code: result.spawnError === undefined ? result.exitCode : null,
      stdout: result.stdout,
    }),
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const labels = { "claude-code": "Claude Code", codex: "Codex" } as const;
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
  const userHome = deps.userHome ?? homedir();
  const run = deps.run ?? defaultRun;
  const status = deps.agentStatus ?? defaultAgentStatus(paths);
  const cli = deps.cliCommand ?? defaultCliCommand();
  let problems = 0;
  const elsewhere = (entry: string | undefined) =>
    `${entry ?? "another copy of Varys"}, not this copy (${cli.at(-1)})`;
  const pass = (text: string) => output.out(`✓ ${text}`);
  const note = (text: string) => output.out(`- ${text}`);
  const problem = (text: string, fix: string) => {
    problems += 1;
    output.err(`! ${text}`);
    output.err(`  Fix: ${fix}`);
  };

  if (!(await exists(paths.config))) {
    problem(`Varys isn't set up in ${paths.home}.`, "run `varys setup`.");
    return problems;
  }
  let config: unknown = {};
  let defaultAgent: AgentName = "claude-code";
  let models: Partial<Record<AgentName, string>> = {};
  try {
    config = await readConfigFile(paths.config);
    const agents = parseAppConfig(config).agent;
    defaultAgent = agents.default;
    models = { "claude-code": agents.claudeCode.model, codex: agents.codex.model };
    pass(`Config: ${paths.config}`);
  } catch (error) {
    problem((error as Error).message, `correct ${paths.config}, or move it away and run setup.`);
  }

  const ready = new Set<AgentName>();
  for (const name of ["claude-code", "codex"] as const) {
    const label = labels[name];
    const available = await status(name);
    if (!available.ok) {
      const reason = `${label}: ${available.reason ?? "not available"}`;
      if (name === defaultAgent) {
        problem(
          reason,
          name === "codex"
            ? "install Codex and run `codex login`."
            : "install Claude Code from https://code.claude.com, run `claude` once and log in.",
        );
      } else {
        note(`${reason} (optional)`);
      }
      continue;
    }
    ready.add(name);
    if (name === "claude-code") {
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
    } else {
      pass(`${label}: signed in`);
    }

    const registered = await run(commands[name], ["mcp", "get", "varys"]);
    if (registered.code !== 0) {
      problem(`The varys MCP server isn't registered with ${label}.`, `${reconnect}.`);
    } else if (!registered.stdout.includes(cli.at(-1) ?? "")) {
      problem(
        `${label}'s varys MCP server runs ${elsewhere(varysEntryIn(registered.stdout))}.`,
        `${reconnect} to point it here.`,
      );
    } else {
      pass(`${label} has the varys MCP server`);
    }
  }

  const locations = hookLocations(deps.env, userHome);
  const hooks = await hookStatus(locations, cli);
  const hookFix = "run `varys hooks install`.";
  // Hooks go into each agent's own config folder, so there is nothing to check without one.
  if (ready.has("claude-code") && (await exists(dirname(locations.claudeSettings)))) {
    if (!hooks.claude) {
      problem(
        "Claude Code's hooks aren't installed, so Varys can't tell you when it finishes.",
        hookFix,
      );
    } else if (!hooks.claudeCurrent && hooks.claudeRuns === undefined) {
      // Installed before Varys answered permission prompts out loud.
      problem(
        "Claude Code's hooks are out of date: permission prompts aren't asked out loud.",
        hookFix,
      );
    } else if (!hooks.claudeCurrent) {
      problem(`Claude Code's hooks run ${elsewhere(hooks.claudeRuns)}.`, hookFix);
    } else {
      pass("Claude Code hooks installed");
    }
  }
  if (ready.has("codex") && (await exists(dirname(locations.codexConfig)))) {
    if (hooks.codexTaken !== undefined) {
      note(
        `Codex already runs its own notify program (${hooks.codexTaken}) and allows only one, ` +
          "so Varys left it as it is and can't hear when Codex finishes. To use Varys's " +
          `instead, replace that line in ${locations.codexConfig} with: ${codexNotifyLine(cli)}`,
      );
    } else if (!hooks.codex) {
      problem("Codex's notification isn't installed.", hookFix);
    } else if (!hooks.codexCurrent) {
      problem(`Codex's notification runs ${elsewhere(hooks.codexRuns)}.`, hookFix);
    } else {
      pass("Codex notification installed");
    }
  }

  if (ready.has("claude-code")) {
    const rc = shellRcFile(deps.env, userHome, deps.platform);
    const text = rc === undefined ? "" : await readFile(rc, "utf8").catch(() => "");
    if (withoutOldAlias(text) !== text) {
      note(
        `${rc} still has the \`claude\` alias an older Varys added. Sessions hear you without it; ` +
          "run `varys setup` to take it out.",
      );
    }
  }

  if (usesOpenAI(config)) {
    const key = findOpenAIKey(config, deps.env);
    if (key === undefined) {
      problem(
        "OpenAI voices need an API key.",
        `put your key between the quotes of "apiKey": "" in ${paths.config} (keys are at ` +
          "https://platform.openai.com/api-keys), or set OPENAI_API_KEY, or run " +
          "`varys setup --local` for voices that run on this computer.",
      );
    } else if (key.placeholder) {
      problem(placeholderWarning(key), "paste your real key.");
    } else {
      const checked = await (deps.checkKey ?? checkOpenAIKey)(key.key);
      const source = describeKeySource(key.source);
      if (checked.ok) {
        pass(`OpenAI key works (from ${source})`);
      } else if (checked.rejected) {
        problem(
          `OpenAI turned down the key in ${source} (${checked.detail}).`,
          "make a new key at https://platform.openai.com/api-keys.",
        );
      } else {
        note(`Couldn't reach OpenAI to check the key: ${checked.detail}`);
      }
    }
  } else {
    pass("Local voices: no OpenAI key needed");
  }

  const routines = await loadRoutines(paths.routines);
  if (routines.problems.length > 0) {
    const count = routines.problems.length;
    problem(`${count} routine${count === 1 ? " has" : "s have"} problems.`, "run `varys check`.");
  } else {
    pass(`${routines.routines.length} routine${routines.routines.length === 1 ? "" : "s"} OK`);
  }
  for (const routine of routines.routines) {
    if (!routine.enabled) continue;
    const agent = routine.agent ?? defaultAgent;
    const model = routine.model ?? models[agent as AgentName] ?? "its default model";
    const label = agent in labels ? labels[agent as AgentName] : agent;
    const greets =
      routine.greeting === undefined ? "" : `, greets at once with "${routine.greeting}"`;
    note(`Routine ${routine.name}: ${label} on ${model}${greets}`);
    if (routine.trigger.on === "person_entered" && routine.greeting === undefined) {
      note(
        `  You hear nothing from ${routine.name} until the agent finishes. Add a line like ` +
          '`greeting: "Welcome back"` to its front matter to be greeted the moment you\'re seen.',
      );
    }
  }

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
    for (const sensor of ["camera", "microphone"] as const) {
      const on = devices.filter((device) => device[sensor]).map((device) => device.name);
      if (on.length === 0) {
        problem(`No ${sensor} is sending to Varys.`, consoleFix);
      } else {
        pass(`${sensor === "camera" ? "Camera" : "Microphone"} on: ${on.join(", ")}`);
      }
    }
  }

  output.out(
    problems === 0
      ? "Everything looks good."
      : `${problems} problem${problems === 1 ? "" : "s"} to fix; see the ! lines.`,
  );
  return problems;
}
