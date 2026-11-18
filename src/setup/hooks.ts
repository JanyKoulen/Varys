import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  claudeAllowedCommand,
  claudeApproveCommand,
  hookQuote as quote,
} from "../agents/claude-code.js";
import { claudeSettingsPath } from "../agents/claude-plugin.js";
import { exists, readEditedFile, writePrivateFile } from "../core/files.js";
import { errorMessage, isRecord, recordOrEmpty } from "../core/unknown.js";

export { claudeAllowedCommand, claudeApproveCommand };

// Agent hooks that call `varys notify`, so Varys knows every session the user has (its folder,
// what it is doing and its last line) and can say "Claude Code needs you". `varys notify` stays
// silent inside runs Varys started itself (VARYS_RUN), always prints `{}` and always exits 0, so
// a hook can never break the user's session.
// Claude Code's PermissionRequest hook calls `varys approve`, which asks "Allow?" out loud. So
// does its PermissionDenied hook, for a step auto mode stopped, and its PreToolUse hook calls
// `varys allowed`, which lets the retry of a step the user allowed out loud through.

const claudeEvents = [
  "Notification",
  "StopFailure",
  // Quiet: they only keep Varys's list of sessions up to date.
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
  "SessionEnd",
] as const;

/** Seconds Claude Code gives a hook; `varys notify` itself gives up on Varys after one. */
const hookTimeout = 5;
/** Long enough for two spoken questions and their answers; the prompt stays on screen meanwhile. */
const approveTimeoutSeconds = 600;
/** Every tool call waits for this hook; `varys allowed` gives up on Varys after three seconds. */
const allowedTimeoutSeconds = 10;

export interface HookLocations {
  /** Claude Code's user settings, `~/.claude/settings.json` (or under CLAUDE_CONFIG_DIR). */
  claudeSettings: string;
  /** Codex's user config, `~/.codex/config.toml` (or under CODEX_HOME). */
  codexConfig: string;
  /** Codex's user hooks, `~/.codex/hooks.json` (or under CODEX_HOME). */
  codexHooks: string;
}

export function hookLocations(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): HookLocations {
  const codexDir = env.CODEX_HOME || join(home, ".codex");
  return {
    claudeSettings: claudeSettingsPath(env, home),
    codexConfig: join(codexDir, "config.toml"),
    codexHooks: join(codexDir, "hooks.json"),
  };
}

/** Claude Code runs hook commands through a shell. */
export function claudeHookCommand(cli: readonly string[]): string {
  return [...cli, "notify", "--source", "claude-code"].map((part) => quote(part)).join(" ");
}

/**
 * A Stop hook waits a few seconds for Varys to say whether to hand the turn back, when the user
 * didn't see it end.
 */
const stopHookTimeout = 10;

/** Events Claude Code needn't wait for: the user's prompt goes on while Varys hears of it. */
const backgroundEvents = new Set<string>(["UserPromptSubmit"]);

/** Every Claude Code hook Varys installs, by event. */
function claudeHooks(cli: readonly string[]): [string, Json][] {
  const notify = { type: "command", command: claudeHookCommand(cli), timeout: hookTimeout };
  return [
    ...claudeEvents.map((event): [string, Json] => [
      event,
      backgroundEvents.has(event)
        ? { ...notify, async: true }
        : event === "Stop"
          ? { ...notify, timeout: stopHookTimeout }
          : notify,
    ]),
    ...(["PermissionRequest", "PermissionDenied"] as const).map((event): [string, Json] => [
      event,
      { type: "command", command: claudeApproveCommand(cli), timeout: approveTimeoutSeconds },
    ]),
    [
      "PreToolUse",
      { type: "command", command: claudeAllowedCommand(cli), timeout: allowedTimeoutSeconds },
    ],
  ];
}

const allClaudeEvents = [...claudeEvents, "PermissionRequest", "PermissionDenied", "PreToolUse"];

const isClaudeHook = (command: unknown) =>
  typeof command === "string" &&
  (command.includes("notify --source claude-code") ||
    /main\.js["']? approve$/.test(command) ||
    /main\.js["']? allowed(?:;|$)/.test(command));

type Json = Record<string, unknown>;

/** A JSON settings file as an object; an empty one when it doesn't exist. */
export async function readJsonObject(path: string): Promise<Json> {
  if (!(await exists(path))) {
    return {};
  }
  const parsed: unknown = JSON.parse(await readEditedFile(path));
  if (!isRecord(parsed)) throw new Error(`${path} is not a JSON object`);
  return parsed;
}

/** Event groups without any of Varys's hooks; groups that held only ours disappear. */
export function withoutVarys(
  groups: unknown,
  isOurs: (command: unknown) => boolean = isClaudeHook,
): unknown[] {
  if (!Array.isArray(groups)) {
    return [];
  }
  return groups.flatMap((group: unknown) => {
    if (!isRecord(group) || !Array.isArray(group.hooks)) {
      return [group];
    }
    const hooks = group.hooks.filter((hook) => !(isRecord(hook) && isOurs(hook.command)));
    return hooks.length === 0 ? [] : [{ ...group, hooks }];
  });
}

function hasVarys(groups: unknown, isOurs: (command: unknown) => boolean = isClaudeHook): boolean {
  return (
    JSON.stringify(withoutVarys(groups, isOurs)) !==
    JSON.stringify(Array.isArray(groups) ? groups : [])
  );
}

async function updateClaude(path: string, cli: readonly string[] | undefined): Promise<boolean> {
  const settings = await readJsonObject(path);
  const hooks: Json = { ...recordOrEmpty(settings.hooks) };
  const wanted = new Map(cli === undefined ? [] : claudeHooks(cli));
  for (const event of allClaudeEvents) {
    const kept = withoutVarys(hooks[event]);
    const hook = wanted.get(event);
    if (hook !== undefined) {
      kept.push({ hooks: [hook] });
    }
    if (kept.length === 0) {
      delete hooks[event];
    } else {
      hooks[event] = kept;
    }
  }
  const next: Json = { ...settings, hooks };
  if (Object.keys(hooks).length === 0) {
    delete next.hooks;
  }
  const before = JSON.stringify(settings);
  if (JSON.stringify(next) === before) {
    return false;
  }
  await writePrivateFile(path, `${JSON.stringify(next, null, 2)}\n`);
  return true;
}

/** Codex's `notify` program gets the payload as its last argument after each finished turn. */
export function codexNotifyLine(cli: readonly string[]): string {
  const parts = [...cli, "notify", "--source", "codex"].map((part) => JSON.stringify(part));
  return `notify = [${parts.join(", ")}]`;
}

const notifyLine = /^[ \t]*notify[ \t]*=.*$/m;
const varysNotifyLine = /^[ \t]*notify[ \t]*=.*"--source",\s*"codex".*\n?/m;
/** A TOML table header, e.g. `[mcp_servers.varys]` or `[[hooks.Stop]]`. */
const tableHeader = /^[ \t]*\[\[?[\w."' -]+\]\]?[ \t]*(?:#.*)?$/m;

/**
 * Codex's config.toml in three parts: a byte order mark, if any; the root keys, which is where
 * `notify` lives; and the tables after them, where a key of the same name is another setting.
 */
function tomlParts(text: string): { bom: string; root: string; tables: string } {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = text.slice(bom.length);
  const at = tableHeader.exec(body)?.index ?? body.length;
  return { bom, root: body.slice(0, at), tables: body.slice(at) };
}

type CodexResult = "added" | "removed" | "unchanged" | "taken";

async function updateCodex(path: string, cli: readonly string[] | undefined): Promise<CodexResult> {
  const { bom, root, tables } = tomlParts((await exists(path)) ? await readFile(path, "utf8") : "");
  const save = (newRoot: string) => writePrivateFile(path, `${bom}${newRoot}${tables}`);
  const ours = varysNotifyLine.test(root);
  if (cli === undefined) {
    if (!ours) return "unchanged";
    await save(root.replace(varysNotifyLine, ""));
    return "removed";
  }
  const line = codexNotifyLine(cli);
  if (ours) {
    if (root.includes(line)) return "unchanged";
    await save(root.replace(varysNotifyLine, `${line}\n`));
    return "added";
  }
  // The user already has a notify program, and Codex only allows one.
  if (notifyLine.test(root)) return "taken";
  // Root keys come before the first [table] in TOML.
  await save(`${line}\n${root}`);
  return "added";
}

// Codex's hooks (`~/.codex/hooks.json`) tell Varys when a session starts, takes a prompt and
// ends, in Claude Code's words. A turn's end still comes from the `notify` line, which needs no
// review: Codex runs a new hook only once the user has trusted it in `/hooks`. Only when another
// program holds the `notify` line does a Stop hook bring the turn's end instead.

/** Codex hook events that only keep Varys's list of sessions up to date. */
const codexEvents = ["SessionStart", "UserPromptSubmit", "SessionEnd"] as const;
const allCodexEvents = [...codexEvents, "Stop"] as const;
/** Codex gives a SessionEnd hook at most three seconds. */
const codexSessionEndTimeout = 3;

/** Codex runs hook commands through a shell, as Claude Code does. */
export function codexHookCommand(cli: readonly string[]): string {
  return [...cli, "notify", "--source", "codex"].map((part) => quote(part)).join(" ");
}

const isCodexHook = (command: unknown) =>
  typeof command === "string" && command.includes("notify --source codex");

/** Every Codex hook Varys installs, by event; with `turnEnds`, a Stop hook too. */
function codexHooks(cli: readonly string[], turnEnds: boolean): [string, Json][] {
  const notify = { type: "command", command: codexHookCommand(cli), timeout: hookTimeout };
  const events: readonly string[] = turnEnds ? allCodexEvents : codexEvents;
  return events.map((event): [string, Json] => [
    event,
    event === "UserPromptSubmit"
      ? { ...notify, async: true }
      : event === "SessionEnd"
        ? { ...notify, timeout: codexSessionEndTimeout }
        : notify,
  ]);
}

/** Puts Varys's hooks in Codex's hooks.json, or takes them out without `cli`. */
async function updateCodexHooks(
  path: string,
  cli: readonly string[] | undefined,
  turnEnds: boolean,
): Promise<boolean> {
  const file = await readJsonObject(path);
  const hooks: Json = { ...recordOrEmpty(file.hooks) };
  const wanted = new Map(cli === undefined ? [] : codexHooks(cli, turnEnds));
  for (const event of allCodexEvents) {
    const kept = withoutVarys(hooks[event], isCodexHook);
    const hook = wanted.get(event);
    if (hook !== undefined) kept.push({ hooks: [hook] });
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  const next: Json = { ...file, hooks };
  if (Object.keys(hooks).length === 0) delete next.hooks;
  if (JSON.stringify(next) === JSON.stringify(file)) return false;
  await writePrivateFile(path, `${JSON.stringify(next, null, 2)}\n`);
  return true;
}

export interface HookOptions {
  locations: HookLocations;
  /** How to run this CLI: the node binary and the entry point. Omit to remove the hooks. */
  cli?: readonly string[];
  say: (line: string) => void;
  /**
   * Only these agents' hooks, e.g. only Codex's when Claude Code gets its hooks from the plugin.
   * By default both, where they are installed.
   */
  agents?: readonly ("claude-code" | "codex")[];
}

/** Adds (or with no `cli`, removes) Varys's hooks for each of the agents that is installed. */
export async function updateHooks({
  locations,
  cli,
  say,
  agents = ["claude-code", "codex"],
}: HookOptions): Promise<number> {
  let problems = 0;
  const verb = cli === undefined ? "Removed" : "Installed";

  if (agents.includes("claude-code") && (await exists(dirname(locations.claudeSettings)))) {
    try {
      const changed = await updateClaude(locations.claudeSettings, cli);
      say(
        changed
          ? `${verb} the Claude Code hooks in ${locations.claudeSettings}.`
          : `Claude Code hooks: ${cli === undefined ? "none to remove" : "already installed"}.`,
      );
    } catch (error) {
      problems += 1;
      say(`Could not update ${locations.claudeSettings}: ${errorMessage(error)}`);
    }
  }

  if (agents.includes("codex") && (await exists(dirname(locations.codexConfig)))) {
    let taken = false;
    try {
      const result = await updateCodex(locations.codexConfig, cli);
      taken = result === "taken";
      if (taken) {
        say(
          `Codex already has a notify program in ${locations.codexConfig}; left it as it is, and Varys hears when a turn ends from a hook instead.`,
        );
      } else if (result === "unchanged") {
        say(`Codex notifications: ${cli === undefined ? "none to remove" : "already installed"}.`);
      } else {
        say(`${verb} the Codex notification in ${locations.codexConfig}.`);
      }
    } catch (error) {
      problems += 1;
      say(`Could not update ${locations.codexConfig}: ${errorMessage(error)}`);
    }
    try {
      const changed = await updateCodexHooks(locations.codexHooks, cli, taken);
      if (!changed) {
        say(`Codex hooks: ${cli === undefined ? "none to remove" : "already installed"}.`);
      } else if (cli === undefined) {
        say(`Removed the Codex hooks in ${locations.codexHooks}.`);
      } else {
        say(
          `Installed the Codex hooks in ${locations.codexHooks}. Codex runs them once you trust them: type /hooks in Codex.`,
        );
      }
    } catch (error) {
      problems += 1;
      say(`Could not update ${locations.codexHooks}: ${errorMessage(error)}`);
    }
  }
  return problems;
}

/**
 * The Varys entry point a command runs, e.g. `/old/varys/dist/cli/main.js`, if it shows one. A
 * path in quotes is read whole, spaces and all.
 */
export function varysEntryIn(text: string): string | undefined {
  const found = /'([^']*main\.js)'|"([^"]*main\.js)"|[^\s"'`,[\]=]*main\.js/.exec(text);
  return found === null ? undefined : (found[1] ?? found[2] ?? found[0]);
}

/** The commands in an event's hook groups. */
function commandsIn(groups: unknown): string[] {
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((group) =>
    isRecord(group) && Array.isArray(group.hooks)
      ? group.hooks.flatMap((hook) =>
          isRecord(hook) && typeof hook.command === "string" ? [hook.command] : [],
        )
      : [],
  );
}

export interface HookState {
  claude: boolean;
  codex: boolean;
  /** With `cli`: every Varys hook runs this copy of Varys, not an older one. */
  claudeCurrent?: boolean;
  codexCurrent?: boolean;
  /** The entry point the existing hooks run, when it isn't this copy. */
  claudeRuns?: string;
  codexRuns?: string;
  /** Hook events this copy of Varys installs that have no Varys hook yet, e.g. from an older setup. */
  claudeMissing?: string[];
  /** Codex has someone else's notify program (this line), and it only allows one. */
  codexTaken?: string;
  /** Codex's hooks.json has Varys's hooks. */
  codexHooks: boolean;
  /** Why Claude Code's settings file couldn't be read, e.g. it isn't plain JSON. */
  claudeUnreadable?: string;
  /** Why Codex's hooks.json couldn't be read. */
  codexHooksUnreadable?: string;
  /** With `cli`: Codex's hooks.json has every hook this copy of Varys installs, running it. */
  codexHooksCurrent?: boolean;
}

/** A settings file as an object, or why it couldn't be read; empty when it doesn't exist. */
async function readSettings(path: string): Promise<{ json: Json; error?: string }> {
  try {
    return { json: await readJsonObject(path) };
  } catch (error) {
    // JSON.parse's own message quotes the file, newlines and all.
    return {
      json: {},
      error: error instanceof SyntaxError ? "not plain JSON" : errorMessage(error),
    };
  }
}

export async function hookStatus(
  locations: HookLocations,
  cli?: readonly string[],
): Promise<HookState> {
  const claude = await readSettings(locations.claudeSettings);
  const installed = recordOrEmpty(claude.json.hooks);
  // Only root keys: a `notify` inside a table is another setting.
  const codexText = tomlParts(
    (await exists(locations.codexConfig)) ? await readFile(locations.codexConfig, "utf8") : "",
  ).root;
  const codexFile = await readSettings(locations.codexHooks);
  const codexInstalled = recordOrEmpty(codexFile.json.hooks);
  const state: HookState = {
    claude: allClaudeEvents.some((event) => hasVarys(installed[event])),
    codex: varysNotifyLine.test(codexText),
    codexHooks: allCodexEvents.some((event) => hasVarys(codexInstalled[event], isCodexHook)),
  };
  if (claude.error !== undefined) state.claudeUnreadable = claude.error;
  if (codexFile.error !== undefined) state.codexHooksUnreadable = codexFile.error;
  if (cli !== undefined) {
    state.claudeCurrent = claudeHooks(cli).every(([event, hook]) =>
      JSON.stringify(installed[event] ?? []).includes(JSON.stringify(hook.command)),
    );
    state.codexCurrent = codexText.includes(codexNotifyLine(cli));
    const missing = allClaudeEvents.filter((event) => !hasVarys(installed[event]));
    if (state.claude && missing.length > 0) state.claudeMissing = missing;
    if (state.claude && !state.claudeCurrent) {
      const ours = allClaudeEvents.flatMap((event) =>
        commandsIn(installed[event]).filter(isClaudeHook),
      );
      const runs = ours.map(varysEntryIn).find((entry) => entry !== cli.at(-1));
      if (runs !== undefined) state.claudeRuns = runs;
    }
    if (state.codex && !state.codexCurrent) {
      const runs = varysEntryIn(varysNotifyLine.exec(codexText)?.[0] ?? "");
      if (runs !== undefined) state.codexRuns = runs;
    }
    const taken = state.codex ? undefined : notifyLine.exec(codexText)?.[0].trim();
    if (taken !== undefined) state.codexTaken = taken;
    state.codexHooksCurrent = codexHooks(cli, taken !== undefined).every(([event, hook]) =>
      JSON.stringify(codexInstalled[event] ?? []).includes(JSON.stringify(hook.command)),
    );
  }
  return state;
}
