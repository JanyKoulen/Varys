import { userToolsVariable } from "../../agents/environment.js";
import { defined } from "../../core/defined.js";
import { serveMcp } from "../../mcp/server.js";
import { loadAgentKinds } from "../../setup/agent-config.js";
import type { Command } from "../command.js";
import { readVersion } from "../version.js";

/**
 * `varys mcp --tool-timeout <seconds>`: how long the agent waits for a tool call, as setup
 * configured it. Anything else is ignored, so an agent's extra arguments never stop the server.
 */
export function mcpToolTimeout(args: readonly string[]): number | undefined {
  const at = args.indexOf("--tool-timeout");
  const joined = args.find((arg) => arg.startsWith("--tool-timeout="));
  const seconds = Number(
    joined !== undefined
      ? joined.slice("--tool-timeout=".length)
      : at === -1
        ? Number.NaN
        : args[at + 1],
  );
  return Number.isInteger(seconds) && seconds > 0 ? seconds : undefined;
}

/** Varys's tools for any agent, as an MCP server on stdio; it runs until the agent hangs up. */
export const command: Command = {
  help: [
    {
      name: "mcp",
      args: "[--tool-timeout <seconds>]",
      summary: "Serve Varys's tools to any agent, as an MCP server on stdio",
      details: "docs/agents.md says how to connect an agent.",
      options: [["--tool-timeout <seconds>", "How long the agent waits for a tool"]],
    },
  ],
  run: async (args, { client, env, paths }) => {
    const toolTimeoutSeconds = mcpToolTimeout(args);
    await serveMcp({
      client,
      version: readVersion(),
      kinds: await loadAgentKinds(paths.config),
      // Varys's own runs don't take messages; they already work for the user's request.
      inbox: env.VARYS_RUN === undefined,
      // Varys's own runs get their own tools, and no emit: a routine that emits could set itself
      // off again and again.
      userSession: env.VARYS_RUN === undefined,
      // A run granted less than the user's own tools can't leave a wait a run with them.
      userTools: env.VARYS_RUN === undefined || env[userToolsVariable] === "1",
      // Varys's own runs keep its tools loaded: the "alwaysLoad" in the config Varys passes is
      // not enough when the user registered the server under the same name without it.
      alwaysLoad: env.VARYS_RUN !== undefined,
      // So words a run passes on reach a session as that run's, not as the user's.
      ...defined({ run: env.VARYS_RUN }),
      toolTimeoutSeconds,
    });
    return 0;
  },
};
