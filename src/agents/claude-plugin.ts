import { homedir } from "node:os";
import { join } from "node:path";
import { readEditedFile } from "../core/files.js";
import { isRecord } from "../core/unknown.js";

/** The Varys plugin in Claude Code: plugin `varys` from the marketplace `varys`. */
export const varysPluginId = "varys@varys";

/** Claude Code's user settings, `~/.claude/settings.json` (or under CLAUDE_CONFIG_DIR). */
export function claudeSettingsPath(env: NodeJS.ProcessEnv = process.env, home = homedir()) {
  return join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json");
}

/** Whether Claude Code settings turn the Varys plugin on. */
export function varysPluginEnabledIn(settings: unknown): boolean {
  return isRecord(settings) && isRecord(settings.enabledPlugins)
    ? settings.enabledPlugins[varysPluginId] === true
    : false;
}

/** Whether the user's Claude Code has the Varys plugin on, from its settings file alone. */
export async function varysPluginOn(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): Promise<boolean> {
  try {
    return varysPluginEnabledIn(JSON.parse(await readEditedFile(claudeSettingsPath(env, home))));
  } catch {
    return false;
  }
}
