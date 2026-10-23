import { copyFile, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

// Older versions of `varys setup` added a `claude` alias that loaded Varys as a Claude Code
// channel, so sessions could hear the user. Claude Code's own messaging does that now, without a
// launch flag, so setup takes out the two lines it wrote and nothing else.

const oldComment =
  "# Added by varys setup: Claude Code with the Varys channel. Delete both lines to undo.";
const oldAlias = "alias claude='claude --dangerously-load-development-channels server:varys'";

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

/** The text without the lines Varys added; the same text when it has none of them. */
export function withoutOldAlias(text: string): string {
  return text
    .split("\n")
    .filter((line) => line !== oldComment && line !== oldAlias)
    .join("\n");
}

function stamp(date: Date): string {
  return date.toISOString().replace(/\D/g, "").slice(0, 14);
}

/**
 * Takes the old alias out of `file`, after backing it up. Resolves with the backup, or
 * undefined when there was nothing to take out.
 */
export async function removeOldAlias(file: string, now = new Date()): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return undefined;
  }
  const next = withoutOldAlias(text);
  if (next === text) return undefined;
  const backup = `${file}.varys-backup-${stamp(now)}`;
  await copyFile(file, backup);
  await writeFile(file, next);
  return backup;
}
