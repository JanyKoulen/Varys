import { homedir } from "node:os";
import { z } from "zod";
import type { OpenSession } from "./kind.js";
import { runCommand } from "./process.js";

// Claude Code's own list of its open sessions: `claude agents --json`, which its docs name as the
// supported way to read session state from outside it. It lists every live session, interactive
// or in the background, with what each one waits on, so Varys knows sessions whose hooks haven't
// reported. Reading it changes nothing.

const row = z.object({
  sessionId: z.string().min(1).max(128).optional(),
  cwd: z.string().max(4096).optional(),
  name: z.string().max(200).optional(),
  pid: z.number().int().positive().optional(),
  /** While its process is alive: busy, waiting or idle. */
  status: z.string().max(40).optional(),
  /** When `status` is waiting, e.g. "permission prompt" or "input needed". */
  waitingFor: z.string().max(80).optional(),
  /** For a background session: working, blocked, done, failed or stopped. */
  state: z.string().max(40).optional(),
});

type Row = z.infer<typeof row>;

/** What a session waits on, in the words Varys uses for it elsewhere. */
function waitNote(waitingFor: string | undefined): string {
  switch (waitingFor) {
    case "permission prompt":
    case "sandbox request":
      return "Needs your permission.";
    case "input needed":
      return "Has a question for you.";
    default:
      return "Needs you.";
  }
}

function stateOf(session: Row): Pick<OpenSession, "state" | "note" | "asks"> | undefined {
  // A live process says what it does right now.
  switch (session.status) {
    case "busy":
      return { state: "working" };
    case "waiting":
      return {
        state: "approval",
        note: waitNote(session.waitingFor),
        ...(session.waitingFor === "input needed" ? { asks: true } : {}),
      };
    case "idle":
      return { state: session.state === "done" ? "waiting" : "idle" };
  }
  // A background session whose process has exited.
  switch (session.state) {
    case "working":
      return { state: "working" };
    case "blocked":
      return { state: "approval", note: "Needs you." };
    case "done":
      return { state: "waiting" };
    case "failed":
      return { state: "waiting", note: "Stopped because of an error." };
    default:
      // Stopped, or a state this version of Varys doesn't know: not open.
      return undefined;
  }
}

/** The open sessions in `claude agents --json` output; undefined when it isn't that list. */
export function parseClaudeSessions(text: string): OpenSession[] | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(json)) return undefined;
  const sessions: OpenSession[] = [];
  for (const item of json) {
    const parsed = row.safeParse(item);
    // Without a session id it can't be matched to its hooks or messaged.
    if (!parsed.success || parsed.data.sessionId === undefined) continue;
    const state = stateOf(parsed.data);
    if (state === undefined) continue;
    const { sessionId, cwd, name, pid } = parsed.data;
    sessions.push({
      sessionId,
      ...state,
      folder: cwd,
      name: name?.trim() || undefined,
      pid,
    });
  }
  return sessions;
}

/** Claude Code's open sessions, by `claude agents --json`; undefined when it can't tell. */
export async function claudeOpenSessions(
  options: { command?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<OpenSession[] | undefined> {
  try {
    const result = await runCommand(options.command ?? "claude", ["agents", "--json"], {
      cwd: homedir(),
      env: options.env ?? process.env,
      timeoutMs: 10_000,
      killGraceMs: 1000,
      signal: options.signal,
    });
    if (result.exitCode !== 0) return undefined;
    return parseClaudeSessions(result.stdout);
  } catch {
    return undefined;
  }
}
