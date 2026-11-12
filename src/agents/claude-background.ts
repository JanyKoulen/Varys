import type { VisibleSession, VisibleStart } from "../core/providers.js";
import { type AskFirstHooks, askFirstSettings, type ClaudeArgs } from "./claude-code.js";
import { varysPluginOn } from "./claude-plugin.js";
import { userSessionEnvironment } from "./environment.js";
import { runCommand } from "./process.js";

// Claude Code leaves sessions started with `claude -p` out of its session list on purpose, so a
// chat Varys runs that way can only be opened by its id. A background session (`claude --bg`) is
// an ordinary session instead: `claude agents` and the resume picker list it, `claude attach`
// opens it, and the user's own hooks and inbox work in it. Varys starts one when a request
// belongs in a project, so the work is where the user can read it and type in it.
//
// The short id `claude --bg` prints is the start of the session's full id, which its hooks
// report, so Varys knows the session by it and tells the user at once, without asking Claude
// Code again. With Remote Control on, the session is listed in the Claude app as well, on the
// desktop and the phone, where the user can read it and type in it.

export interface BackgroundOptions {
  /** The project folder the session works in. */
  cwd: string;
  command?: string;
  /** Arguments placed before Varys's own, e.g. a script path when `command` is node. */
  commandArgs?: string[];
  model?: string;
  /** The PermissionRequest and PermissionDenied hook that asks the user out loud. */
  approveCommand?: string;
  /** The PreToolUse hook that lets a stopped step through once the user allowed it out loud. */
  allowedCommand?: string;
  env?: NodeJS.ProcessEnv;
  /** How long `claude --bg` may take. */
  timeoutMs?: number;
  /**
   * Whether the session is also listed in the Claude app, through Claude's Remote Control. On
   * unless turned off; it needs a Claude subscription, and without one the session runs as before.
   */
  remoteControl?: boolean;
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
  options: Pick<BackgroundOptions, "model" | "remoteControl"> & { hooks?: AskFirstHooks },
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
      // Listed in the Claude app too, where the user's other chats are, under the same name.
      ...(options.remoteControl === false
        ? []
        : start.resume === undefined && name !== ""
          ? ["--remote-control", name]
          : ["--remote-control"]),
      "--permission-mode",
      "auto",
      "--settings",
      askFirstSettings(options.hooks),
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
  const started = await launch(start, options, options.remoteControl);
  // Listing it in the Claude app is extra: when Claude Code refuses that, e.g. without a Claude
  // subscription, the session starts without it, as it did before.
  if (!started.ok && started.refused && options.remoteControl !== false) {
    const plain = await launch(start, options, false);
    if (plain.ok) return plain;
  }
  return started.ok ? started : { ok: false, reason: started.reason };
}

/** One try at `claude --bg`; `refused` when Claude Code ran and turned it down. */
async function launch(
  start: VisibleStart,
  options: BackgroundOptions,
  remoteControl: boolean | undefined,
): Promise<
  { ok: true; id: string; open: string } | { ok: false; reason: string; refused: boolean }
> {
  // The Varys plugin brings the same permission hooks, under other commands, and Claude Code
  // runs both: the user would be asked twice.
  const plugin = await varysPluginOn(options.env ?? process.env);
  const built = backgroundArgs(start, {
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(remoteControl === undefined ? {} : { remoteControl }),
    ...(plugin || options.approveCommand === undefined
      ? {}
      : {
          hooks: {
            approve: options.approveCommand,
            ...(options.allowedCommand === undefined ? {} : { allowed: options.allowedCommand }),
          },
        }),
  });
  if (!built.ok) return { ok: false, reason: built.reason, refused: false };
  const started = await runCommand(
    options.command ?? "claude",
    [...(options.commandArgs ?? []), ...built.args],
    {
      cwd: options.cwd,
      // Not marked as Varys's run: the session is the user's, and its hooks report it.
      env: userSessionEnvironment(options.env ?? process.env),
      timeoutMs: options.timeoutMs ?? 30_000,
    },
  );
  if (started.spawnError !== undefined) {
    return {
      ok: false,
      refused: false,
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
      // It exited with an error: nothing started, so trying again starts no second session.
      refused: started.exitCode !== 0 && started.exitCode !== null,
      reason:
        said === ""
          ? `claude --bg exited with ${started.exitCode ?? started.signal}`
          : `claude --bg: ${said}`,
    };
  }
  return { ok: true, id, open: `claude attach ${id}` };
}
