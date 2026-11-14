import { loadAgentKinds } from "../../app/config.js";
import { serveMcp } from "../../mcp/server.js";
import type { Command } from "../command.js";
import { readVersion } from "../version.js";

/** Varys's tools for any agent, as an MCP server on stdio; it runs until the agent hangs up. */
export const command: Command = {
  help: [
    {
      name: "mcp",
      summary:
        "Serve say, look, now, watch, ask, when, learn, checkin and emit as an MCP server on stdio, for any agent (see docs/agents.md)",
    },
  ],
  run: async (_args, { client, env, paths }) => {
    await serveMcp({
      client,
      version: readVersion(),
      kinds: await loadAgentKinds(paths.config),
      // Varys's own runs don't take messages; they already work for the user's request.
      inbox: env.VARYS_RUN === undefined,
      // A routine that emits could set itself off again and again.
      canEmit: env.VARYS_RUN === undefined,
      // Varys's own runs keep its tools loaded: the "alwaysLoad" in the config Varys passes is
      // not enough when the user registered the server under the same name without it.
      alwaysLoad: env.VARYS_RUN !== undefined,
    });
    return 0;
  },
};
