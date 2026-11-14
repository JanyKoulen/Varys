import {
  answeredOnScreen,
  hookOutput,
  judged,
  permissionRequestSchema,
  retryOutput,
} from "../../chats/approve.js";
import { autoAllowed, tempRoots } from "../../chats/auto-allow.js";
import { ControlError } from "../../control/control-client.js";
import { errorMessage } from "../../core/unknown.js";
import type { Command } from "../command.js";

/**
 * Claude Code's PermissionRequest hook. Asks the user out loud and prints the decision; prints
 * `{}` (the prompt stays on screen) when nobody answers clearly, the user answers on screen
 * first, or Varys isn't running. In a run Varys started, which has no screen, an unclear answer
 * is a no.
 *
 * Also Claude Code's PermissionDenied hook, for a step auto mode stopped: asks out loud, and on
 * a yes tells Claude it may try the step again, which `varys allowed` then lets through.
 *
 * Always exits 0, so it can never break the session.
 */
export const command: Command = {
  help: [
    {
      name: "approve",
      summary:
        'Claude Code\'s PermissionRequest and PermissionDenied hook: ask "Allow?" out loud and answer the prompt, or let Claude retry a step auto mode stopped (reads the hook payload on stdin)',
    },
  ],
  run: async (_args, { output, client, env, readStdin, answered }) => {
    let result = "{}";
    const done = new AbortController();
    try {
      const parsed = permissionRequestSchema.safeParse(JSON.parse((await readStdin()) || "null"));
      if (!parsed.success) return 0;
      const request = parsed.data;
      if (request.hook_event_name === "PermissionDenied") {
        if (request.session_id === undefined || !judged(request.reason)) return 0;
        const { decision } = await client.approve({
          toolName: request.tool_name,
          toolInput: request.tool_input,
          sessionId: request.session_id,
          stopped: request.reason ?? "",
          ...(request.cwd === undefined ? {} : { folder: request.cwd }),
          ...(env.VARYS_RUN === undefined ? {} : { run: true }),
        });
        result = retryOutput(decision);
        return 0;
      }
      // Cleaning up a scratch file in the temp folder isn't worth asking about out loud.
      const roots = await tempRoots(env);
      if (
        (await autoAllowed(request.tool_name, request.tool_input, request.cwd, roots)) !== undefined
      ) {
        result = hookOutput("allow");
        return 0;
      }
      const onScreen = new AbortController();
      if (request.transcript_path !== undefined) {
        void (answered ?? answeredOnScreen)(request.transcript_path, request, done.signal).then(
          () => onScreen.abort(),
        );
      }
      const { decision, answer } = await client.approve(
        {
          toolName: request.tool_name,
          toolInput: request.tool_input,
          ...(request.session_id === undefined ? {} : { sessionId: request.session_id }),
          ...(request.cwd === undefined ? {} : { folder: request.cwd }),
          ...(env.VARYS_RUN === undefined ? {} : { run: true }),
        },
        onScreen.signal,
      );
      if (!onScreen.signal.aborted) {
        result = hookOutput(decision, answer, { run: env.VARYS_RUN !== undefined });
      }
    } catch (error) {
      if (
        !(error instanceof ControlError) &&
        !(error instanceof SyntaxError) &&
        !(error instanceof Error && error.name === "AbortError")
      ) {
        output.err(`varys approve: ${errorMessage(error)}`);
      }
    } finally {
      done.abort();
      output.out(result);
    }
    return 0;
  },
};
