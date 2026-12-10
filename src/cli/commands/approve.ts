import {
  answeredOnScreen,
  codexToolInput,
  compactToolInput,
  hardToUndoPrograms,
  hookOutput,
  isShellTool,
  judged,
  permissionRequestSchema,
  retryOutput,
} from "../../chats/approve.js";
import { autoAllowed, tempRoots } from "../../chats/auto-allow.js";
import { ControlError, NotRunningError } from "../../control/control-client.js";
import { errorMessage } from "../../core/unknown.js";
import { createScreen } from "../../sensors/screen.js";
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
 * With `--source codex`, Codex's PermissionRequest hook, which answers the same way. Codex shows
 * its own question only once the hook is done, so nothing on screen answers meanwhile. In a run
 * Varys started it leaves the step to Codex's own reviewer, as before.
 *
 * Always exits 0, so it can never break the session.
 */
export const command: Command = {
  help: [
    {
      name: "approve",
      summary:
        "Claude Code's PermissionRequest and PermissionDenied hook, and Codex's PermissionRequest hook with --source codex: ask \"Allow?\" out loud and answer the prompt, or let Claude retry a step auto mode stopped (reads the hook payload on stdin)",
    },
  ],
  run: async (args, { output, client, env, readStdin, answered, inFront }) => {
    let result = "{}";
    const done = new AbortController();
    const onScreen = new AbortController();
    try {
      const codex = args[0] === "--source" && args[1] === "codex";
      const parsed = permissionRequestSchema.safeParse(JSON.parse((await readStdin()) || "null"));
      if (!parsed.success) return 0;
      const request = codex
        ? { ...parsed.data, tool_input: codexToolInput(parsed.data.tool_input) }
        : parsed.data;
      // Codex's reviewer judges what a run Varys started asks for, as it did before.
      if (codex && (env.VARYS_RUN || request.hook_event_name !== "PermissionRequest")) return 0;
      // Codex shows its own question only once this hook is done. With its window in front the
      // user is there to answer it, so it shows at once rather than after a spoken question.
      if (codex && (await (inFront ?? ((pid) => createScreen().inFront(pid)))(process.ppid))) {
        return 0;
      }
      const harness = codex ? { harness: "codex" } : {};
      // A run Varys started, by its id: Varys knows what that run may do, such as send one
      // message the user already said yes to.
      const run = env.VARYS_RUN || undefined;
      // Found in the whole command: Varys gets a long one cut short.
      const command = isShellTool(request.tool_name) ? request.tool_input.command : undefined;
      const programs =
        typeof command === "string" ? hardToUndoPrograms(command, request.tool_name) : [];
      const named = programs.length === 0 ? {} : { programs };
      if (request.hook_event_name === "PermissionDenied") {
        if (request.session_id === undefined || !judged(request.reason)) return 0;
        const { decision } = await client.approve({
          toolName: request.tool_name,
          toolInput: compactToolInput(request.tool_input),
          sessionId: request.session_id,
          stopped: request.reason ?? "",
          ...named,
          folder: request.cwd,
          ...(run === undefined ? {} : { run }),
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
      // Codex shows its own question only once this hook is done: no answer on screen meanwhile.
      if (request.transcript_path !== undefined && !codex) {
        void (answered ?? answeredOnScreen)(request.transcript_path, request, done.signal).then(
          () => onScreen.abort(),
        );
      }
      const { decision, answer } = await client.approve(
        {
          toolName: request.tool_name,
          toolInput: compactToolInput(request.tool_input),
          sessionId: request.session_id,
          folder: request.cwd,
          ...named,
          ...(run === undefined ? {} : { run }),
          ...harness,
        },
        onScreen.signal,
      );
      if (!onScreen.signal.aborted) {
        result = hookOutput(decision, answer, { run: env.VARYS_RUN !== undefined });
      }
    } catch (error) {
      // Varys not running, the user answering on screen, a payload that isn't a request and one
      // too large to ask about are ordinary; anything else, such as a bad request, is worth a line.
      const expected =
        error instanceof NotRunningError ||
        (error instanceof ControlError && error.status === 413) ||
        error instanceof SyntaxError ||
        onScreen.signal.aborted ||
        (error instanceof Error && error.name === "AbortError");
      if (!expected) output.err(`varys approve: ${errorMessage(error)}`);
    } finally {
      done.abort();
      output.out(result);
    }
    return 0;
  },
};
