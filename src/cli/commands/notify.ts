import { parseArgs } from "node:util";
import { allSessionAgents, findSessionAgent } from "../../agents/kinds.js";
import { readChatTitle } from "../../chats/chat-title.js";
import { harnessOf } from "../../chats/harness.js";
import {
  inClaudeCodeTerms,
  notificationMessage,
  parseHookStatus,
  quietEvents,
} from "../../chats/notify.js";
import { ControlError } from "../../control/control-client.js";
import { defined } from "../../core/defined.js";
import { errorMessage, isRecord } from "../../core/unknown.js";
import { loadAgentKinds } from "../../setup/config.js";
import type { Command } from "../command.js";

/**
 * What a session is told when it starts while Varys is running, so any session can reach the
 * user out loud, not only the ones Varys started. Only a session that takes messages, such as
 * Claude Code's, hears that `when` messages it later.
 */
export function varysNote(takesMessages: boolean): string {
  const then = takesMessages
    ? "then messages this session so you can carry on"
    : "then says the line you give it";
  return [
    "Varys is running on this computer: the user's voice assistant, with the room's camera, microphone and speaker. The user may be away from the screen.",
    `Use the varys MCP tools whenever they help you serve the user: now says whether they're in the room and what was heard, with no picture; look sees through the camera; say speaks a short line; ask asks a question out loud and returns their spoken answer; and when waits (with no tokens used) for them to come back to their desk, a sound like the doorbell, or another event, ${then}.`,
    "When they're away from the screen, Varys is the only way they hear you: say what you finished or found that they'd want to know, and ask when you need their decision to go on, in one or two short spoken sentences rather than every step.",
  ].join("\n");
}

/**
 * A SessionStart hook's answer that adds `text` to the new session's context, in the agent's own
 * words: Cursor has a key of its own; Claude Code's form is also Codex's and Gemini CLI's.
 */
export function sessionStartAnswer(source: string, text: string): Record<string, unknown> {
  return source === "cursor"
    ? { additional_context: text }
    : { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } };
}

/**
 * A Stop hook's answer that hands the turn back with `note`, in Claude Code's words: the session
 * goes on, and the note shows as the hook's feedback rather than as an error.
 */
export function handBackAnswer(note: string): Record<string, unknown> {
  return { hookSpecificOutput: { hookEventName: "Stop", additionalContext: note } };
}

/** How long a Stop hook waits for Varys to say whether to hand the turn back. */
const handBackTimeoutMs = 4000;

/**
 * Called from agents' hooks, e.g. Claude Code's and Codex's. It must never block or fail the user's session, so
 * it always prints JSON (`{}` unless it has something to add; Codex expects JSON from hooks)
 * and exits 0.
 */
export const command: Command = {
  help: [
    {
      name: "notify",
      summary: "Announce an agent hook event (reads the hook payload on stdin)",
    },
  ],
  run: async (args, { output, client, env, paths, readStdin, findHarness }) => {
    let result = "{}";
    try {
      if (env.VARYS_RUN !== undefined) {
        // A run Varys started itself; announcing it would talk back to Varys.
        return 0;
      }
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { source: { type: "string" } },
      });
      // Codex's `notify` setting passes the payload as the last argument; hooks use stdin.
      const raw = positionals.at(-1) ?? (await readStdin());
      const source = values.source ?? "agent";
      // Gemini CLI's and Cursor's hooks are read in Claude Code's words.
      const payload = inClaudeCodeTerms(JSON.parse(raw || "null"));
      const event = isRecord(payload) ? payload.hook_event_name : undefined;
      // These only keep Varys's list of sessions up to date; the list says when a turn ends.
      const quiet = quietEvents.has(String(event));
      // The built-in agents and any added in config.json: their names, processes and inboxes.
      const kinds = await loadAgentKinds(paths.config);
      const message = quiet ? undefined : notificationMessage(source, payload, kinds);
      const tasks: Promise<void>[] = [];
      if (message !== undefined) {
        tasks.push(client.notify({ source, message }));
      }
      const status = parseHookStatus(payload);
      if (status !== undefined) {
        const starting = event === "SessionStart" && !status.end;
        tasks.push(
          (async () => {
            // Tells two sessions in one folder apart.
            const harness = await (
              findHarness ?? (() => harnessOf(process.ppid, allSessionAgents(kinds)))
            )();
            const pid = harness === undefined ? {} : { harnessPid: harness.pid };
            const kind = findSessionAgent(source, kinds) ?? findSessionAgent(harness?.agent, kinds);
            const from = kind?.id;
            // Where the session takes messages, if its agent gives its hooks one.
            const socket = kind?.inboxIn?.(env, status.sessionId);
            if (status.end) {
              await client.checkOut({ ...status, ...pid });
            } else {
              const { transcript, stopHook, ...update } = status;
              // Its title in the agent's list of chats and the Claude app tells it apart.
              const title = transcript === undefined ? undefined : await readChatTitle(transcript);
              // Claude Code's Stop hook can hand the turn back with a note, once.
              const handsBack = stopHook !== undefined && from === "claude-code";
              const note = await client.status(
                {
                  ...update,
                  ...pid,
                  ...defined({ harness: from }),
                  ...(socket === undefined || socket === "" ? {} : { socket }),
                  ...defined({ title }),
                  ...(handsBack ? { handsBack: true } : {}),
                  ...(stopHook?.active === true ? { handedBack: true } : {}),
                },
                handsBack ? handBackTimeoutMs : undefined,
              );
              if (handsBack && stopHook.active !== true && note !== undefined) {
                result = JSON.stringify(handBackAnswer(note));
              }
            }
            // Varys answered, so it is running: tell the new session it can use it.
            if (starting) {
              result = JSON.stringify(
                sessionStartAnswer(source, varysNote(socket !== undefined && socket !== "")),
              );
            }
          })(),
        );
      }
      for (const outcome of await Promise.allSettled(tasks)) {
        if (outcome.status === "rejected") throw outcome.reason;
      }
    } catch (error) {
      if (!(error instanceof ControlError) && !(error instanceof SyntaxError)) {
        output.err(`varys notify: ${errorMessage(error)}`);
      }
    } finally {
      output.out(result);
    }
    return 0;
  },
};
