import { askFirstRule } from "../../agents/ask-first.js";
import {
  answeredOnScreen,
  askFirstOutput,
  codexToolCallSchema,
  codexToolInput,
  compactToolInput,
  couldNotAsk,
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
import { isVarysTool } from "../../core/varys-tools.js";
import { createScreen } from "../../sensors/screen.js";
import type { Command, CommandContext } from "../command.js";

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
 * Also the PreToolUse hook of a Codex run Varys started with the user's tools: before a step the
 * ask-first rules name, as a Claude Code run's permission check does, it asks out loud, lets the
 * step go on after a yes and stops it otherwise.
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
      const payload: unknown = JSON.parse((await readStdin()) || "null");
      const step = codex ? codexToolCallSchema.safeParse(payload) : undefined;
      if (step?.success === true) {
        result = await beforeCodexStep(step.data, { output, client, env });
        return 0;
      }
      const parsed = permissionRequestSchema.safeParse(payload);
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

/**
 * Before a step of a Codex run Varys started: asks out loud when an ask-first rule names it, and
 * answers Codex's PreToolUse hook. Anything else, and Varys's own tools, go on without asking.
 */
async function beforeCodexStep(
  step: ReturnType<typeof codexToolCallSchema.parse>,
  { output, client, env }: Pick<CommandContext, "output" | "client" | "env">,
): Promise<string> {
  const run = env.VARYS_RUN || undefined;
  // Only Varys's own runs get this hook.
  if (run === undefined || isVarysTool(step.tool_name)) return "{}";
  if (askFirstRule(step.tool_name, step.tool_input) === undefined) return "{}";
  // Cleaning up a scratch file in the temp folder isn't worth asking about out loud.
  if (
    (await autoAllowed(step.tool_name, step.tool_input, step.cwd, await tempRoots(env))) !==
    undefined
  ) {
    return "{}";
  }
  const command = step.tool_name === "Bash" ? step.tool_input.command : undefined;
  const programs = typeof command === "string" ? hardToUndoPrograms(command) : [];
  try {
    const { decision, answer } = await client.approve({
      toolName: step.tool_name,
      toolInput: compactToolInput(step.tool_input),
      sessionId: step.session_id,
      folder: step.cwd,
      ...(programs.length === 0 ? {} : { programs }),
      run,
      harness: "codex",
    });
    return askFirstOutput(decision, answer);
  } catch (error) {
    // Nobody could be asked, so the step isn't taken.
    if (!(error instanceof NotRunningError)) output.err(`varys approve: ${errorMessage(error)}`);
    return askFirstOutput("unclear", "", couldNotAsk);
  }
}
