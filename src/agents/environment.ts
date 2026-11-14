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

/** The name PATH has in `env`: Windows spells it `Path`. */
export function pathKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
}

/** A copy of `env` whose PATH also has the folders the agent CLIs are usually installed in. */
function withAgentPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const key = pathKey(env);
  const entries = (env[key] ?? "").split(delimiter).filter((entry) => entry !== "");
  for (const directory of extraPathDirectories()) {
    if (!entries.includes(directory)) {
      entries.push(directory);
    }
  }
  return { ...env, [key]: entries.join(delimiter) };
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
  return withAgentPath({ ...base, ...extra, VARYS_RUN: runId });
}

/**
 * The environment for a session Varys starts for the user to see and keep, e.g. in Claude
 * Code's own list. Without VARYS_RUN: its hooks report it to Varys like any session the user
 * opened, which is how Varys hears it finish and passes it what the user says next.
 */
export function userSessionEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { VARYS_RUN: _run, ...rest } = base;
  return withAgentPath(rest);
}
