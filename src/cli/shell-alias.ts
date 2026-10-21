import { access, appendFile, copyFile, readFile } from "node:fs/promises";
import { basename, join } from "node:path";

// Claude Code only passes the user's spoken messages to a session started with the varys
// channel. An alias makes every `claude` start that way. Varys's own runs call the binary
// directly, so the alias never reaches them.

export const channelCommand = "claude --dangerously-load-development-channels server:varys";
export const aliasLine = `alias claude='${channelCommand}'`;
const aliasComment =
  "# Added by varys setup: Claude Code with the Varys channel. Delete both lines to undo.";

/** The startup file of the user's shell, or undefined for shells Varys doesn't edit. */
export function shellRcFile(
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const shell = basename(env.SHELL ?? "");
  if (shell === "zsh") return join(env.ZDOTDIR || home, ".zshrc");
  // Terminal on macOS opens login shells, which read .bash_profile and not .bashrc.
  if (shell === "bash") return join(home, platform === "darwin" ? ".bash_profile" : ".bashrc");
  return undefined;
}

/** "ours" when a `claude` alias already loads the channel, "other" for the user's own. */
export type AliasState = "ours" | "other" | "none";

export function aliasState(text: string): AliasState {
  const definitions = text
    .split("\n")
    .filter((line) => /^\s*(alias\s+claude=|(function\s+)?claude\s*\(\))/.test(line));
  if (definitions.some((line) => line.includes("server:varys"))) return "ours";
  return definitions.length > 0 ? "other" : "none";
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    await access(path);
  } catch {
    return undefined;
  }
  return readFile(path, "utf8");
}

export async function readAliasState(file: string): Promise<AliasState> {
  return aliasState((await readIfExists(file)) ?? "");
}

function stamp(date: Date): string {
  return date.toISOString().replace(/\D/g, "").slice(0, 14);
}

export type AliasResult =
  | { result: "added"; backup?: string }
  | { result: "exists" }
  | { result: "taken" };

/** Appends the alias after backing the file up; never replaces an alias the user has. */
export async function addChannelAlias(file: string, now = new Date()): Promise<AliasResult> {
  const text = await readIfExists(file);
  const state = aliasState(text ?? "");
  if (state === "ours") return { result: "exists" };
  if (state === "other") return { result: "taken" };
  let backup: string | undefined;
  if (text !== undefined) {
    backup = `${file}.varys-backup-${stamp(now)}`;
    await copyFile(file, backup);
  }
  const gap = text === undefined || text === "" ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  await appendFile(file, `${gap}${aliasComment}\n${aliasLine}\n`);
  return backup === undefined ? { result: "added" } : { result: "added", backup };
}
