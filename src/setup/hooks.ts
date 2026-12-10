import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { HookRun } from "../agents/claude-args.js";
import {
  claudeAllowedCommand,
  claudeApproveCommand,
  claudeVarysHook,
  claudeVarysToolsCommand,
  hookQuote as quote,
} from "../agents/claude-code.js";
import { claudeSettingsPath } from "../agents/claude-plugin.js";
import { codexApproveCommand } from "../agents/codex.js";
import { type CodexTrust, trustCodexHooks, type WantedCodexHook } from "../agents/codex-hooks.js";
import { exists, readEditedFile, writePrivateFile } from "../core/files.js";
import { jsonMistakeWords } from "../core/json-mistake.js";
import { errorMessage, isRecord, recordOrEmpty } from "../core/unknown.js";
import { varysToolsMatcher } from "../core/varys-tools.js";

// Agent hooks that call `varys notify`, so Varys knows every session the user has (its folder,
// what it is doing and its last line) and can say "Claude Code needs you". `varys notify` stays
// silent inside runs Varys started itself (VARYS_RUN), always prints `{}` and always exits 0, so
// a hook can never break the user's session.
// Claude Code's PermissionRequest hook calls `varys approve`, which asks "Allow?" out loud. So
// does its PermissionDenied hook, for a step auto mode stopped, and its PreToolUse hook calls
// `varys allowed`, which lets the retry of a step the user allowed out loud through. A second
// PreToolUse hook, for Varys's own tools only, lets them run without asking: speaking, listening
// and looking are what Varys is for, so a session never stops to ask about them.
// Codex's PermissionRequest hook calls `varys approve --source codex`, which asks the same way.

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

/** The hook that tells Varys what a Claude Code session does. */
export function claudeHookCommand(cli: readonly string[], platform = process.platform): HookRun {
  return claudeVarysHook(cli, ["notify", "--source", "claude-code"], platform);
}

/**
 * A Stop hook waits a few seconds for Varys to say whether to hand the turn back, when the user
 * didn't see it end.
 */
const stopHookTimeout = 10;

/** Events Claude Code needn't wait for: the user's prompt goes on while Varys hears of it. */
const backgroundEvents = new Set<string>(["UserPromptSubmit"]);

/** A hook Varys installs: its event, the hook, and the tools it runs for (all when left out). */
type WantedHook = [event: string, hook: Json, matcher?: string];

/** Every Claude Code hook Varys installs, by event. */
function claudeHooks(cli: readonly string[], platform: NodeJS.Platform): WantedHook[] {
  const notify = { type: "command", ...claudeHookCommand(cli, platform), timeout: hookTimeout };
  return [
    ...claudeEvents.map(
      (event): WantedHook => [
        event,
        backgroundEvents.has(event)
          ? { ...notify, async: true }
          : event === "Stop"
            ? { ...notify, timeout: stopHookTimeout }
            : notify,
      ],
    ),
    ...(["PermissionRequest", "PermissionDenied"] as const).map(
      (event): WantedHook => [
        event,
        { type: "command", ...claudeApproveCommand(cli, platform), timeout: approveTimeoutSeconds },
      ],
    ),
    [
      "PreToolUse",
      { type: "command", ...claudeAllowedCommand(cli, platform), timeout: allowedTimeoutSeconds },
    ],
    [
      "PreToolUse",
      { type: "command", ...claudeVarysToolsCommand(cli, platform), timeout: hookTimeout },
      varysToolsMatcher,
    ],
  ];
}

const allClaudeEvents = [...claudeEvents, "PermissionRequest", "PermissionDenied", "PreToolUse"];

/**
 * What a hook runs, as one line: its command, or a program and its arguments (as Varys's hooks
 * on Windows have them) with each one quoted where it needs to be.
 */
function hookLine(hook: unknown): string | undefined {
  if (!isRecord(hook) || typeof hook.command !== "string") return undefined;
  if (!Array.isArray(hook.args)) return hook.command;
  const words = [hook.command, ...hook.args.filter((arg) => typeof arg === "string")];
  return words.map((word) => quote(word, "win32")).join(" ");
}

const isClaudeHook = (command: unknown) =>
  typeof command === "string" &&
  (command.includes("notify --source claude-code") ||
    /main\.js["']? approve$/.test(command) ||
    /main\.js["']? allowed(?: --varys-tools)?(?:;|$)/.test(command));

type Json = Record<string, unknown>;

/**
 * Why a file of an agent's couldn't be changed, and what to run once it is fixed: the file's
 * name is said once, as a JSON mistake already names it.
 */
function couldNotChange(
  what: string,
  path: string,
  error: unknown,
  cli: readonly string[] | undefined,
): string {
  const message = errorMessage(error);
  const why = message.includes(path) ? message : `${path}: ${message}`;
  const again = cli === undefined ? "`varys hooks remove`" : "`varys hooks install`";
  return `Could not change the ${what}. ${why}\nOnce that is fixed, run ${again} again.`;
}

/** A JSON settings file as an object; an empty one when it doesn't exist. */
export async function readJsonObject(path: string): Promise<Json> {
  if (!(await exists(path))) {
    return {};
  }
  const text = await readEditedFile(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    // JSON.parse's own words give a character count; these give the line, with a mark under it.
    throw new SyntaxError(jsonMistakeWords(path, text, errorMessage(error)), { cause: error });
  }
  if (!isRecord(parsed)) throw new Error(`${path} must hold one JSON object, { … }.`);
  return parsed;
}

/** Rewrites a JSON settings file through `change`; resolves with whether anything changed. */
export async function updateJsonFile(path: string, change: (file: Json) => Json): Promise<boolean> {
  const file = await readJsonObject(path);
  const next = change(file);
  if (JSON.stringify(next) === JSON.stringify(file)) return false;
  await writePrivateFile(path, `${JSON.stringify(next, null, 2)}\n`);
  return true;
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
    const hooks = group.hooks.filter((hook) => !(isRecord(hook) && isOurs(hookLine(hook))));
    return hooks.length === 0 ? [] : [{ ...group, hooks }];
  });
}

function hasVarys(groups: unknown, isOurs: (command: unknown) => boolean = isClaudeHook): boolean {
  return (
    JSON.stringify(withoutVarys(groups, isOurs)) !==
    JSON.stringify(Array.isArray(groups) ? groups : [])
  );
}

/**
 * Puts the `wanted` hooks, by event, in an agent's hooks file, in place of any of Varys's it held
 * for those events; with none wanted, takes them out. The user's own hooks stay. Resolves with
 * whether the file changed.
 */
async function updateHookFile(
  path: string,
  events: readonly string[],
  wanted: readonly WantedHook[],
  isOurs: (command: unknown) => boolean,
): Promise<boolean> {
  return updateJsonFile(path, (file) => {
    const hooks: Json = { ...recordOrEmpty(file.hooks) };
    for (const event of events) {
      const kept = withoutVarys(hooks[event], isOurs);
      for (const [wantedEvent, hook, matcher] of wanted) {
        if (wantedEvent === event) kept.push({ matcher, hooks: [hook] });
      }
      if (kept.length === 0) delete hooks[event];
      else hooks[event] = kept;
    }
    const next: Json = { ...file, hooks };
    if (Object.keys(hooks).length === 0) delete next.hooks;
    return next;
  });
}

/** Puts Varys's hooks in Claude Code's settings.json, or takes them out without `cli`. */
function updateClaude(
  path: string,
  cli: readonly string[] | undefined,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const wanted = cli === undefined ? [] : claudeHooks(cli, platform);
  return updateHookFile(path, allClaudeEvents, wanted, isClaudeHook);
}

/** Codex's `notify` program gets the payload as its last argument after each finished turn. */
export function codexNotifyLine(cli: readonly string[]): string {
  const parts = [...cli, "notify", "--source", "codex"].map((part) => JSON.stringify(part));
  return `notify = [${parts.join(", ")}]`;
}

/** Codex's `notify` key among the root keys: its text, where it starts, and the program it runs. */
interface NotifyKey {
  /** The whole key, up to and with its line's end; an array may span several lines. */
  text: string;
  index: number;
  /** The program and its arguments, or undefined when the value isn't an array of strings. */
  program: string[] | undefined;
}

const notifyStart = /^[ \t]*notify[ \t]*=[ \t]*/m;
/** What may sit between an array's strings: spaces, line ends, commas and comments. */
const arrayFiller = /^(?:\s|,|#[^\n]*)*/;
/** A TOML string: basic, with JSON's escapes, or literal, in single quotes. */
const tomlString = /^(?:"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)')/;

/**
 * Finds `notify` in Codex's root keys. Varys writes it on one line, but Codex and other tools
 * may write the array over several, one string a line.
 */
function findNotify(root: string): NotifyKey | undefined {
  const start = notifyStart.exec(root);
  if (start === null) return undefined;
  const valueAt = start.index + start[0].length;
  const program = root.startsWith("[", valueAt) ? readArray(root, valueAt + 1) : undefined;
  const valueEnd = program?.end ?? valueAt;
  const lineEnd = root.indexOf("\n", valueEnd);
  const end = lineEnd === -1 ? root.length : lineEnd + 1;
  return { text: root.slice(start.index, end), index: start.index, program: program?.strings };
}

/** The strings of a TOML array from just after its `[`, and where it ends; undefined if it isn't one. */
function readArray(text: string, from: number): { strings: string[]; end: number } | undefined {
  const strings: string[] = [];
  let at = from;
  for (;;) {
    at += arrayFiller.exec(text.slice(at))?.[0].length ?? 0;
    if (text.startsWith("]", at)) return { strings, end: at + 1 };
    const found = tomlString.exec(text.slice(at));
    if (found === null) return undefined;
    if (found[2] !== undefined) strings.push(found[2]);
    else {
      try {
        strings.push(JSON.parse(`"${found[1] ?? ""}"`) as string);
      } catch {
        return undefined;
      }
    }
    at += found[0].length;
  }
}

/** Varys's own notify program: any copy of Varys, run with `notify --source codex`. */
function isVarysNotify(key: NotifyKey | undefined): key is NotifyKey {
  const program = key?.program ?? [];
  return program.some(
    (part, index) => part === "--source" && program[index + 1] === "codex" && index > 0,
  );
}

/** Varys's notify program, run by this copy of Varys. */
function runsThisCopy(key: NotifyKey | undefined, cli: readonly string[]): boolean {
  const wanted = [...cli, "notify", "--source", "codex"];
  const program = key?.program;
  return program?.length === wanted.length && program.every((part, i) => part === wanted[i]);
}

/** The program a notify key runs, as a person would type it, e.g. `terminal-notifier -title Codex`. */
function notifyProgram(key: NotifyKey): string {
  if (key.program === undefined) return key.text.trim();
  return key.program
    .map((part) => (/^[\w./:@%+=-]+$/.test(part) ? part : JSON.stringify(part)))
    .join(" ");
}

/** The root keys with the notify key replaced by `line`, or taken out when it is empty. */
function replaceNotify(root: string, key: NotifyKey, line: string): string {
  return root.slice(0, key.index) + line + root.slice(key.index + key.text.length);
}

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
  const key = findNotify(root);
  const ours = isVarysNotify(key);
  if (cli === undefined) {
    if (!ours) return "unchanged";
    await save(replaceNotify(root, key, ""));
    return "removed";
  }
  const line = codexNotifyLine(cli);
  if (ours) {
    if (runsThisCopy(key, cli)) return "unchanged";
    await save(replaceNotify(root, key, `${line}\n`));
    return "added";
  }
  // The user already has a notify program, and Codex only allows one.
  if (key !== undefined) return "taken";
  // Root keys come before the first [table] in TOML.
  await save(`${line}\n${root}`);
  return "added";
}

// Codex's hooks (`~/.codex/hooks.json`) tell Varys when a session starts, takes a prompt and
// ends, in Claude Code's words. A turn's end still comes from the `notify` line. Only when another
// program holds the `notify` line does a Stop hook bring the turn's end instead. Codex runs a hook
// only once it is trusted, as the user would in `/hooks`: the user said yes to connecting Codex,
// so setup trusts the hooks it installs, and only those (codex-hooks.ts).

/** Codex hook events that only keep Varys's list of sessions up to date. */
const codexEvents = ["SessionStart", "UserPromptSubmit", "SessionEnd"] as const;
const allCodexEvents = [...codexEvents, "Stop", "PermissionRequest"] as const;
/** Codex gives a SessionEnd hook at most three seconds. */
const codexSessionEndTimeout = 3;

/** Codex runs hook commands through a shell, as Claude Code does. */
export function codexHookCommand(cli: readonly string[]): string {
  return [...cli, "notify", "--source", "codex"].map((part) => quote(part)).join(" ");
}

const isCodexHook = (command: unknown) =>
  typeof command === "string" &&
  (command.includes("notify --source codex") || command.includes("approve --source codex"));

/**
 * Every Codex hook Varys installs, by event; with `turnEnds`, a Stop hook too. The
 * PermissionRequest hook asks "Allow?" out loud before Codex shows its own question.
 */
function codexHooks(cli: readonly string[], turnEnds: boolean): [string, Json][] {
  const notify = { type: "command", command: codexHookCommand(cli), timeout: hookTimeout };
  const events: readonly string[] = turnEnds ? [...codexEvents, "Stop"] : codexEvents;
  return [
    ...events.map((event): [string, Json] => [
      event,
      event === "UserPromptSubmit"
        ? { ...notify, async: true }
        : event === "SessionEnd"
          ? { ...notify, timeout: codexSessionEndTimeout }
          : notify,
    ]),
    [
      "PermissionRequest",
      { type: "command", command: codexApproveCommand(cli), timeout: approveTimeoutSeconds },
    ],
  ];
}

/** The Codex hooks Varys installs, as Codex lists them to be trusted. */
function wantedCodexHooks(cli: readonly string[], turnEnds: boolean): WantedCodexHook[] {
  return codexHooks(cli, turnEnds).map(([event, hook]) => ({
    event,
    command: String(hook.command),
  }));
}

/** Trusts Varys's hooks in Codex's hooks.json, by asking Codex itself. */
export type TrustCodexHooks = (
  hooksFile: string,
  wanted: readonly WantedCodexHook[],
) => Promise<CodexTrust>;

/** Asks the Codex on PATH, with the Codex home the hooks file is in. */
const trustWithCodex: TrustCodexHooks = (hooksFile, wanted) => {
  const home = dirname(hooksFile);
  return trustCodexHooks(
    { env: { ...process.env, CODEX_HOME: home }, cwd: home },
    hooksFile,
    wanted,
  );
};

/** Puts Varys's hooks in Codex's hooks.json, or takes them out without `cli`. */
function updateCodexHooks(
  path: string,
  cli: readonly string[] | undefined,
  turnEnds: boolean,
): Promise<boolean> {
  const wanted = cli === undefined ? [] : codexHooks(cli, turnEnds);
  return updateHookFile(path, allCodexEvents, wanted, isCodexHook);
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
  platform?: NodeJS.Platform;
  /** How Varys's Codex hooks are trusted once installed; by default the Codex on PATH says how. */
  trustCodex?: TrustCodexHooks;
}

/** Adds (or with no `cli`, removes) Varys's hooks for each of the agents that is installed. */
export async function updateHooks({
  locations,
  cli,
  say,
  agents = ["claude-code", "codex"],
  platform = process.platform,
  trustCodex = trustWithCodex,
}: HookOptions): Promise<number> {
  let problems = 0;
  const verb = cli === undefined ? "Removed" : "Installed";

  if (agents.includes("claude-code") && (await exists(dirname(locations.claudeSettings)))) {
    try {
      const changed = await updateClaude(locations.claudeSettings, cli, platform);
      say(
        changed
          ? `${verb} the Claude Code hooks in ${locations.claudeSettings}.`
          : `Claude Code hooks: ${cli === undefined ? "none to remove" : "already installed"}.`,
      );
    } catch (error) {
      problems += 1;
      say(couldNotChange("Claude Code hooks", locations.claudeSettings, error, cli));
    }
  }

  if (agents.includes("codex") && (await exists(dirname(locations.codexConfig)))) {
    let taken = false;
    try {
      const result = await updateCodex(locations.codexConfig, cli);
      taken = result === "taken";
      if (taken) {
        say(
          `Codex keeps your own notify program in ${locations.codexConfig}; Varys hears when a Codex turn ends from its hook instead.`,
        );
      } else if (result === "unchanged") {
        say(`Codex notifications: ${cli === undefined ? "none to remove" : "already installed"}.`);
      } else {
        say(`${verb} the Codex notification in ${locations.codexConfig}.`);
      }
    } catch (error) {
      problems += 1;
      say(couldNotChange("Codex notification", locations.codexConfig, error, cli));
    }
    try {
      const changed = await updateCodexHooks(locations.codexHooks, cli, taken);
      if (cli === undefined) {
        say(
          changed
            ? `Removed the Codex hooks in ${locations.codexHooks}.`
            : "Codex hooks: none to remove.",
        );
      } else {
        const trust = await trustCodex(locations.codexHooks, wantedCodexHooks(cli, taken));
        const review =
          "unavailable" in trust || trust.untrusted > 0
            ? " Codex runs them once you trust them: type /hooks in Codex."
            : "";
        say(
          changed
            ? `Installed the Codex hooks in ${locations.codexHooks}.${review}`
            : `Codex hooks: already installed.${review}`,
        );
        if ("added" in trust && trust.added > 0) {
          say(`Trusted Varys's Codex hooks in ${locations.codexConfig}, so Codex runs them.`);
        }
      }
    } catch (error) {
      problems += 1;
      say(couldNotChange("Codex hooks", locations.codexHooks, error, cli));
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

/** The commands in an event's hook groups, each as one line. */
function commandsIn(groups: unknown): string[] {
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((group) =>
    isRecord(group) && Array.isArray(group.hooks)
      ? group.hooks.flatMap((hook) => {
          const line = hookLine(hook);
          return line === undefined ? [] : [line];
        })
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
  /** Codex runs someone else's notify program (this one), and it only allows one. */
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
  platform: NodeJS.Platform = process.platform,
): Promise<HookState> {
  const claude = await readSettings(locations.claudeSettings);
  const installed = recordOrEmpty(claude.json.hooks);
  // Only root keys: a `notify` inside a table is another setting.
  const notify = findNotify(
    tomlParts(
      (await exists(locations.codexConfig)) ? await readFile(locations.codexConfig, "utf8") : "",
    ).root,
  );
  const codexFile = await readSettings(locations.codexHooks);
  const codexInstalled = recordOrEmpty(codexFile.json.hooks);
  const state: HookState = {
    claude: allClaudeEvents.some((event) => hasVarys(installed[event])),
    codex: isVarysNotify(notify),
    codexHooks: allCodexEvents.some((event) => hasVarys(codexInstalled[event], isCodexHook)),
  };
  if (claude.error !== undefined) state.claudeUnreadable = claude.error;
  if (codexFile.error !== undefined) state.codexHooksUnreadable = codexFile.error;
  if (cli !== undefined) {
    state.claudeCurrent = claudeHooks(cli, platform).every(([event, hook]) =>
      commandsIn(installed[event]).includes(hookLine(hook) ?? ""),
    );
    state.codexCurrent = runsThisCopy(notify, cli);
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
      const runs = varysEntryIn(notify?.text ?? "");
      if (runs !== undefined) state.codexRuns = runs;
    }
    const taken = state.codex ? undefined : notify && notifyProgram(notify);
    if (taken !== undefined) state.codexTaken = taken;
    state.codexHooksCurrent = codexHooks(cli, taken !== undefined).every(([event, hook]) =>
      JSON.stringify(codexInstalled[event] ?? []).includes(JSON.stringify(hook.command)),
    );
  }
  return state;
}
