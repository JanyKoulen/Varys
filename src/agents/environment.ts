import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { ToolGrant } from "../core/providers.js";

/**
 * Set in a run Varys starts with the user's own tools (`tools: [user]`). Varys's MCP server in
 * the run reads it: only such a run may leave a wait something to do later with those tools, so
 * a run granted less can't plant a later run with more.
 */
export const userToolsVariable = "VARYS_USER_TOOLS";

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
  run: { runId: string; tools: readonly ToolGrant[] },
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  // Never passed on from Varys's own environment: only the run's grants decide it.
  const { [userToolsVariable]: _, ...rest } = { ...base, ...extra };
  const user = run.tools.some((grant) => grant.kind === "user");
  return withAgentPath({
    ...rest,
    VARYS_RUN: run.runId,
    ...(user ? { [userToolsVariable]: "1" } : {}),
  });
}

/**
 * The environment for a session Varys starts for the user to see and keep, e.g. in Claude
 * Code's own list. Without VARYS_RUN: its hooks report it to Varys like any session the user
 * opened, which is how Varys hears it finish and passes it what the user says next.
 */
export function userSessionEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { VARYS_RUN: _run, [userToolsVariable]: _user, ...rest } = base;
  return withAgentPath(rest);
}
