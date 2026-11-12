import type { VisibleSession, VisibleStart } from "../core/providers.js";
import { askFirstSettings, type ClaudeArgs } from "./claude-code.js";
import { varysPluginOn } from "./claude-plugin.js";
import { userSessionEnvironment } from "./environment.js";
import { runCommand } from "./process.js";

// Claude Code leaves sessions started with `claude -p` out of its session list on purpose, so a
// chat Varys runs that way can only be opened by its id. A background session (`claude --bg`) is
// an ordinary session instead: `claude agents` and the resume picker list it, `claude attach`
// opens it, and the user's own hooks and inbox work in it. Varys starts one when a request
// belongs in a project, so the work is where the user can read it and type in it.

export interface BackgroundOptions {
  /** The project folder the session works in. */
  cwd: string;
  command?: string;
  /** Arguments placed before Varys's own, e.g. a script path when `command` is node. */
  commandArgs?: string[];
  model?: string;
  /** The PermissionRequest hook that asks the user out loud, as in Varys's own runs. */
  approveCommand?: string;
  env?: NodeJS.ProcessEnv;
  /** How long `claude --bg` and `claude agents` may each take. */
  timeoutMs?: number;
}

/** Claude Code shows this much of a session's name. */
const maxName = 60;

/**
 * The arguments that start a background session, or why it can't have one. It runs with the
 * user's own settings, as Varys's runs for voice requests do: auto mode, with the actions that
 * are hard to take back asked out loud.
 */
export function backgroundArgs(
  start: VisibleStart,
  options: Pick<BackgroundOptions, "model" | "approveCommand">,
): ClaudeArgs {
  if (!start.tools.some((grant) => grant.kind === "user")) {
    return {
      ok: false,
      reason: "a session the user can open runs with their own settings, not narrower tools",
    };
  }
  const name = start.name.replace(/\s+/g, " ").trim().slice(0, maxName);
  return {
    ok: true,
    args: [
      "--bg",
      // A chat carried on keeps the name it has. One that was a background session already
      // goes on as a copy, since it keeps its own options: it is listed and opens the same way.
      ...(start.resume === undefined
        ? name === ""
          ? []
          : ["--name", name]
        : ["--resume", start.resume]),
      "--permission-mode",
      "auto",
      "--settings",
      askFirstSettings(options.approveCommand),
      "--chrome",
      ...(options.model === undefined ? [] : ["--model", options.model]),
      // The prompt is the user's words, which could start with a dash.
      "--",
      start.prompt,
    ],
  };
}

/** The short id in what `claude --bg` prints: "backgrounded · 7c5dcf5d · fix the tests". */
export function backgroundedId(output: string): string | undefined {
  return /\bbackgrounded\W+([0-9a-f]{6,})\b/i.exec(output)?.[1];
}

/** The full session id of background session `id`, from `claude agents --json`. */
export function listedSessionId(json: string, id: string): string | undefined {
  let listed: unknown;
  try {
    listed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!Array.isArray(listed)) return undefined;
  for (const entry of listed) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (record.id === id && typeof record.sessionId === "string") return record.sessionId;
  }
  return undefined;
}

/** The last thing Claude Code printed, e.g. why it refused, as one line for the log. */
function lastLine(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return (lines.at(-1) ?? "").slice(0, 300);
}

/**
 * Starts a Claude Code background session in the folder. It fails, for Varys to run the request
 * its own way, where Claude Code can't: an older version without background sessions, agent view
 * turned off, or a folder the user never opened Claude Code in, which it doesn't trust yet.
 */
export async function startClaudeBackground(
  start: VisibleStart,
  options: BackgroundOptions,
): Promise<VisibleSession> {
  // The Varys plugin brings the same permission hook, under another command, and Claude Code
  // runs both: the user would be asked twice.
  const plugin = await varysPluginOn(options.env ?? process.env);
  const built = backgroundArgs(start, {
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(plugin || options.approveCommand === undefined
      ? {}
      : { approveCommand: options.approveCommand }),
  });
  if (!built.ok) return { ok: false, reason: built.reason };
  const command = options.command ?? "claude";
  const prefix = options.commandArgs ?? [];
  const run = {
    cwd: options.cwd,
    // Not marked as Varys's run: the session is the user's, and its hooks report it.
    env: userSessionEnvironment(options.env ?? process.env),
    timeoutMs: options.timeoutMs ?? 30_000,
  };
  const started = await runCommand(command, [...prefix, ...built.args], run);
  if (started.spawnError !== undefined) {
    return {
      ok: false,
      reason:
        started.spawnError.code === "ENOENT"
          ? "claude was not found on PATH"
          : started.spawnError.message,
    };
  }
  const output = `${started.stdout}\n${started.stderr}`;
  const id = backgroundedId(output);
  if (started.exitCode !== 0 || id === undefined) {
    const said = lastLine(output);
    return {
      ok: false,
      reason:
        said === ""
          ? `claude --bg exited with ${started.exitCode ?? started.signal}`
          : `claude --bg: ${said}`,
    };
  }
  // The full id, which the session's hooks report and `claude --resume` takes.
  const listed = await runCommand(
    command,
    [...prefix, "agents", "--json", "--all", "--cwd", options.cwd],
    { ...run, timeoutMs: Math.min(run.timeoutMs, 10_000) },
  );
  const sessionId = listed.exitCode === 0 ? listedSessionId(listed.stdout, id) : undefined;
  return {
    ok: true,
    id,
    ...(sessionId === undefined ? {} : { sessionId }),
    open: `claude attach ${id}`,
  };
}
