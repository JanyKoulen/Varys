import { realpath } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { pathKey } from "../agents/environment.js";
import { exists } from "../core/files.js";

// How the user's Codex was installed, which says the one command that updates it: Codex is a
// package of npm (or Bun or pnpm) and a Homebrew cask.

/** Where the `codex` a terminal with this `env` runs is, links followed; undefined if none. */
async function codexOnPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const names = platform === "win32" ? ["codex.cmd", "codex.exe", "codex"] : ["codex"];
  const folders = (env[pathKey(env)] ?? "").split(delimiter).filter((folder) => folder !== "");
  for (const folder of folders) {
    for (const name of names) {
      const file = join(folder, name);
      if (await exists(file)) return realpath(file).catch(() => file);
    }
  }
  return undefined;
}

/** The command that updates the user's Codex; undefined when how it was installed is unclear. */
export async function codexUpdateCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const codex = await codexOnPath(env, platform);
  if (codex === undefined) return undefined;
  if (/[\\/]Caskroom[\\/]codex[\\/]/.test(codex)) return "brew upgrade --cask codex";
  if (/[\\/]Cellar[\\/]codex[\\/]/.test(codex)) return "brew upgrade codex";
  // npm links the command into its package, or on Windows writes a script beside its folder.
  const npm =
    /[\\/]node_modules[\\/]@openai[\\/]codex[\\/]/.test(codex) ||
    (await exists(join(dirname(codex), "node_modules", "@openai", "codex")));
  if (!npm) return undefined;
  if (/[\\/]\.bun[\\/]/.test(codex)) return "bun install -g @openai/codex@latest";
  if (/[\\/]pnpm[\\/]/i.test(codex)) return "pnpm add -g @openai/codex@latest";
  return "npm install -g @openai/codex@latest";
}
