import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

/**
 * Directories where the agent CLIs are usually installed but which a service or app launcher
 * often leaves off PATH: `~/.local/bin` (Claude Code's installer) and the folder of the running
 * Node binary (npm global installs such as Codex under nvm).
 */
export function extraPathDirectories(): string[] {
  return [join(homedir(), ".local", "bin"), dirname(process.execPath)];
}

function pathKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
}

/**
 * The environment for an agent run. VARYS_RUN tells hooks in the user's agent config that this
 * run was started by Varys, so they don't report it back to Varys as a notification.
 */
export function agentEnvironment(
  base: NodeJS.ProcessEnv,
  runId: string,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...extra, VARYS_RUN: runId };
  const key = pathKey(env);
  const entries = (env[key] ?? "").split(delimiter).filter((entry) => entry !== "");
  for (const directory of extraPathDirectories()) {
    if (!entries.includes(directory)) {
      entries.push(directory);
    }
  }
  env[key] = entries.join(delimiter);
  return env;
}
