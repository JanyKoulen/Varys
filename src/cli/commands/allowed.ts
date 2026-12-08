import { rm } from "node:fs/promises";
import {
  allowedOutput,
  compactToolInput,
  toolCallSchema,
  varysToolOutput,
} from "../../chats/approve.js";
import { ControlError, NotRunningError } from "../../control/control-client.js";
import { retryFilePath } from "../../control/control-protocol.js";
import { errorMessage } from "../../core/unknown.js";
import { isVarysTool } from "../../core/varys-tools.js";
import type { Command } from "../command.js";

/**
 * Claude Code's PreToolUse hook. Lets a tool call run when it is the retry of a step auto mode
 * stopped and the user then allowed out loud, once; prints `{}` for every other call, so the
 * session's own permission checks decide. With `--varys-tools`, the hook Claude Code runs only
 * for Varys's own tools: lets each of them run without asking in the user's sessions. Always
 * exits 0.
 */
export const command: Command = {
  help: [
    {
      name: "allowed",
      summary:
        "Claude Code's PreToolUse hook: let that retry run once, when the user said yes out loud (reads the hook payload on stdin)",
    },
  ],
  run: async (args, { output, client, env, paths, readStdin }) => {
    let result = "{}";
    try {
      const parsed = toolCallSchema.safeParse(JSON.parse((await readStdin()) || "null"));
      if (!parsed.success) return 0;
      const call = parsed.data;
      if (args[0] === "--varys-tools") {
        // A hook's yes would override a run's own narrow grants, so Varys's runs keep to them.
        if (env.VARYS_RUN === undefined && isVarysTool(call.tool_name)) result = varysToolOutput();
        return 0;
      }
      const yes = await client.allowed({
        sessionId: call.session_id,
        toolName: call.tool_name,
        toolInput: compactToolInput(call.tool_input),
      });
      if (yes) result = allowedOutput();
    } catch (error) {
      // Left behind by a Varys that stopped: without it the launcher answers without Node again.
      if (error instanceof NotRunningError) await rm(retryFilePath(paths), { force: true });
      // A payload that isn't a tool call, or one too large to have been asked about, is
      // ordinary; Varys turning the request away otherwise is not.
      else if (
        !(error instanceof SyntaxError) &&
        !(error instanceof ControlError && error.status === 413)
      ) {
        output.err(`varys allowed: ${errorMessage(error)}`);
      }
    } finally {
      output.out(result);
    }
    return 0;
  },
};
