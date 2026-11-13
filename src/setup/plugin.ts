import { access, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { varysPluginId } from "../agents/claude-plugin.js";
import { runCommand } from "../agents/process.js";
import type { VarysPaths } from "../core/paths.js";
import { isRecord } from "../core/unknown.js";
import { type HookLocations, hookStatus, updateHooks } from "./hooks.js";

// Varys reaches Claude Code as one plugin: the tools (its MCP server), the hooks and the skill,
// in plugin/. This copy of Varys is also the marketplace that lists it, so Claude Code reads the
// plugin in place: updating this copy updates every session, with nothing to reinstall.

/** The plugin `varys` from the marketplace `varys`, as Claude Code names it. */
export const claudePluginId = varysPluginId;

/** This copy of Varys, which holds the marketplace that lists the plugin. */
export function packageRoot(): string {
  return resolve(fileURLToPath(new URL("../../", import.meta.url)));
}

/** The plugin itself, inside this copy of Varys. */
export function pluginFolder(root = packageRoot()): string {
  return join(root, "plugin");
}

/** Runs an agent CLI command; resolves with its exit code, or null when it couldn't run. */
export type Exec = (command: string, args: string[]) => Promise<number | null>;

/**
 * Installs the Varys plugin in Claude Code for every session: adds this copy of Varys as the
 * `varys` marketplace (pointing one added from another copy here instead) and installs and
 * turns on the plugin from it. Resolves with whether it worked.
 */
export async function installClaudePlugin(exec: Exec, root = packageRoot()): Promise<boolean> {
  const added = await exec("claude", ["plugin", "marketplace", "add", root, "--scope", "user"]);
  if (added !== 0) return false;
  const installed = await exec("claude", ["plugin", "install", claudePluginId, "--scope", "user"]);
  if (installed !== 0) return false;
  // On again, in case the user once turned it off; it says so when it already is.
  await exec("claude", ["plugin", "enable", claudePluginId, "--scope", "user"]);
  return true;
}

export interface ClaudePluginState {
  enabled: boolean;
  /** Where sessions load it from: this copy's plugin folder when all is well. */
  folder?: string;
  /** Why it didn't load, as Claude Code reports it. */
  errors: string[];
}

/** The Varys plugin in `claude plugin list --json`, or undefined when it isn't installed. */
export function parsePluginList(stdout: string): ClaudePluginState | undefined {
  let list: unknown;
  try {
    list = JSON.parse(stdout.slice(Math.max(0, stdout.indexOf("["))));
  } catch {
    return undefined;
  }
  if (!Array.isArray(list)) return undefined;
  const entry = list.find(
    (item): item is Record<string, unknown> => isRecord(item) && item.id === claudePluginId,
  );
  if (entry === undefined) return undefined;
  const folder = entry.readFromFolder ?? entry.installPath;
  const errors = Array.isArray(entry.errors)
    ? entry.errors.filter((error): error is string => typeof error === "string")
    : [];
  return {
    enabled: entry.enabled === true,
    ...(typeof folder === "string" ? { folder } : {}),
    errors,
  };
}

/** Whether Claude Code has the Varys plugin; false when it can't tell. */
export async function claudePluginInstalled(): Promise<boolean> {
  const result = await runCommand("claude", ["plugin", "list", "--json"], {
    cwd: homedir(),
    env: process.env,
    timeoutMs: 30_000,
  });
  return result.exitCode === 0 && parsePluginList(result.stdout) !== undefined;
}

/** Whether two paths name the same folder, following links (on a Mac, /tmp is /private/tmp). */
export async function sameFolder(a: string | undefined, b: string): Promise<boolean> {
  if (a === undefined) return false;
  const real = (path: string) => realpath(path).catch(() => resolve(path));
  return (await real(a)) === (await real(b));
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** A skill folder `varys setup` copied there, as opposed to one the user wrote. */
async function isCopiedSkill(folder: string): Promise<boolean> {
  const skill = await readFile(join(folder, "SKILL.md"), "utf8").catch(() => "");
  return /^name: varys$/m.test(skill) && (await exists(join(folder, "references")));
}

export interface OldSetup {
  exec: Exec;
  locations: HookLocations;
  /** The user's home folder, where the skill was copied. */
  userHome: string;
}

/**
 * Takes out what Varys used to add to Claude Code one piece at a time (the MCP server, the hooks
 * in settings.json and a copy of the skill), which the plugin now brings. Left in, each would
 * run twice. Resolves with what it took out.
 */
export async function removeOldClaudeSetup({
  exec,
  locations,
  userHome,
}: OldSetup): Promise<string[]> {
  const removed: string[] = [];
  if ((await exec("claude", ["mcp", "remove", "--scope", "user", "varys"])) === 0) {
    removed.push("the varys MCP server");
  }
  if ((await hookStatus(locations)).claude) {
    await updateHooks({ locations, only: "claude-code", say: () => {} });
    removed.push(`the hooks in ${locations.claudeSettings}`);
  }
  const skill = join(userHome, ".claude", "skills", "varys");
  if (await isCopiedSkill(skill)) {
    await rm(skill, { recursive: true, force: true });
    removed.push(`the copy of the skill in ${skill}`);
  }
  return removed;
}

/**
 * Remembers the Node that runs setup, for the plugin's `varys` command: Claude Code opened from
 * the Dock doesn't have the shell's PATH to find Node by.
 */
export async function recordNode(paths: Pick<VarysPaths, "home">, node = process.execPath) {
  await writeFile(join(paths.home, "node-path"), `${node}\n`);
}
