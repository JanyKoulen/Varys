import { homedir } from "node:os";
import { errorMessage } from "../core/unknown.js";
import { type CommandResult, runCommand } from "./process.js";
import type { InboxResult } from "./session-inbox.js";

// Codex (0.149 and later) takes messages for a running session through `codex queue`: the
// shared Codex service keeps the message and starts a turn with it as soon as the session is
// free, never in the middle of one. A Codex session's inbox is its thread id, which its hooks
// report as their session id.

/** A Codex thread id: a UUID. Anything else is never passed on as an argument. */
const threadId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The session's inbox, from the session id its hooks report; undefined if that isn't a thread id. */
export function codexInbox(sessionId: string | undefined): string | undefined {
  return sessionId !== undefined && threadId.test(sessionId) ? sessionId : undefined;
}

/** `codex queue` arguments that put `text` into the thread's queue. */
export function codexQueueArgs(thread: string, text: string): string[] {
  // With `=`, words that start with a dash stay the message instead of reading as a flag.
  return ["queue", `--thread=${thread}`, `--message=${text}`];
}

/**
 * What became of the message, from how `codex queue` ended. A failure never reads as a closed
 * session: what Codex says then isn't a stable promise, and a session wrongly taken for closed
 * would drop off Varys's list.
 */
export function codexQueueResult(result: CommandResult): InboxResult {
  if (result.exitCode === 0) return { sent: true };
  if (result.spawnError?.code === "ENOENT") {
    return { sent: false, reason: "failed", error: "Codex isn't installed here" };
  }
  if (result.timedOut) {
    return { sent: false, reason: "failed", error: "Codex didn't take it in time" };
  }
  const said = `${result.stderr}\n${result.stdout}`;
  if (/unrecognized subcommand|unexpected argument/i.test(said)) {
    return { sent: false, reason: "failed", error: "it needs Codex 0.149 or later" };
  }
  const line = said
    .split("\n")
    .map((each) => each.trim())
    .find((each) => each !== "");
  return { sent: false, reason: "failed", error: line ?? "codex queue failed" };
}

/** Puts the user's words into a running Codex session's queue. Never throws. */
export async function sendToCodex(
  thread: string,
  text: string,
  {
    command = "codex",
    env = process.env,
    timeoutMs = 15_000,
  }: { command?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<InboxResult> {
  if (codexInbox(thread) === undefined) {
    return { sent: false, reason: "failed", error: "that isn't a Codex session" };
  }
  try {
    const result = await runCommand(command, codexQueueArgs(thread, text), {
      cwd: homedir(),
      env,
      timeoutMs,
    });
    return codexQueueResult(result);
  } catch (error) {
    return { sent: false, reason: "failed", error: errorMessage(error) };
  }
}
