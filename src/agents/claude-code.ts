import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { retryFileName } from "../core/paths.js";
import type { Agent } from "../core/providers.js";
import {
  type ClaudeCodeOptions,
  claudeCodeArgs,
  claudeCodePrompt,
  type HookRun,
} from "./claude-args.js";
import { startClaudeBackground } from "./claude-background.js";
import {
  claudeCodeAvailability,
  claudeCodeReply,
  claudeToolCalls,
  createClaudeAnswerReader,
} from "./claude-output.js";
import { openClaudeCodeSession } from "./claude-session.js";
import { claudeOpenSessions } from "./claude-sessions.js";
import { agentEnvironment } from "./environment.js";
import type { AgentKind } from "./kind.js";
import { consumeLines, runCommand, runsProgram, shellQuote } from "./process.js";
import { sendToInbox } from "./session-inbox.js";

// Claude Code as an agent kind: one-off runs, sessions and the hook commands Varys installs.
// How it is started is in claude-args.ts, how its output is read in claude-output.ts.

export function createClaudeCodeAgent(options: ClaudeCodeOptions): Agent {
  const command = options.command ?? "claude";
  const prefix = options.commandArgs ?? [];
  const baseEnv = options.env ?? process.env;
  const commandOptions = {
    cwd: options.cwd,
    killGraceMs: options.killGraceMs,
  };

  return {
    name: "claude-code",
    asksAloud: options.approveCommand !== undefined,

    openSession: (session) => openClaudeCodeSession(options, session),

    startVisible: (start) =>
      startClaudeBackground(start, {
        cwd: options.cwd,
        command,
        commandArgs: prefix,
        env: baseEnv,
        model: options.model,
        approveCommand: options.approveCommand,
        allowedCommand: options.allowedCommand,
        remoteControl: options.remoteControl,
      }),

    async available() {
      // Only asks the CLI; Varys never reads Claude Code's credential files.
      const result = await runCommand(command, [...prefix, "auth", "status", "--json"], {
        ...commandOptions,
        env: baseEnv,
        timeoutMs: 15_000,
      });
      return claudeCodeAvailability(result);
    },

    async run(request, signal) {
      const built = claudeCodeArgs(request, options);
      if (!built.ok) {
        return { ok: false, spoken: "", error: "denied", detail: built.reason };
      }
      let lines = "";
      // Keeps a character cut between two reads until its last byte comes.
      const decoder = new StringDecoder("utf8");
      const watch = request.onProgress;
      const answer =
        request.onText === undefined ? undefined : createClaudeAnswerReader(request.onText);
      const result = await runCommand(command, [...prefix, ...built.args], {
        ...commandOptions,
        env: agentEnvironment(baseEnv, request, {
          // Without this, `claude -p` can wait up to 10 minutes for background work after a turn.
          CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "5000",
        }),
        input: claudeCodePrompt(request),
        timeoutMs: request.timeoutMs,
        signal,
        ...(watch === undefined ? {} : { onSpawn: () => watch({ type: "started" }) }),
        ...(watch === undefined && answer === undefined
          ? {}
          : {
              onStdout: (chunk) => {
                lines = consumeLines(lines, decoder.write(chunk), (line) => {
                  answer?.(line);
                  if (watch === undefined) return;
                  for (const call of claudeToolCalls(line)) watch({ type: "tool", ...call });
                });
              },
            }),
      });
      return claudeCodeReply(result);
    },
  };
}

/**
 * Quotes one word of a hook command, which the agent runs through a shell. Outside Windows in
 * single quotes, where the shell expands nothing: in double quotes a `$` or backtick in a folder
 * name would run or change the command.
 */
export function hookQuote(part: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[A-Za-z0-9_./:@=+-]+$/.test(part)) return part;
  return platform === "win32"
    ? `"${part.replaceAll('"', '\\"')}"`
    : `'${part.replaceAll("'", "'\\''")}'`;
}

/**
 * A Claude Code hook that runs Varys with these words. Outside Windows a line for the shell. On
 * Windows Claude Code starts the program itself (its hooks' `args`, Claude Code 2.1.139 and
 * later): its shell there is Git Bash, or PowerShell where Git isn't installed, and PowerShell
 * reads a quoted program such as "C:\Program Files\nodejs\node.exe" as text, not as a command.
 */
export function claudeVarysHook(
  cli: readonly string[],
  words: readonly string[],
  platform: NodeJS.Platform = process.platform,
): HookRun {
  if (platform === "win32") {
    const [command = "", ...args] = cli;
    return { command, args: [...args, ...words] };
  }
  return { command: [...cli, ...words].map((part) => hookQuote(part, platform)).join(" ") };
}

/**
 * The PermissionRequest hook, which answers "Allow?" with what the user says, and the
 * PermissionDenied hook, which asks about a step auto mode stopped.
 */
export function claudeApproveCommand(cli: readonly string[], platform = process.platform): HookRun {
  return claudeVarysHook(cli, ["approve"], platform);
}

/**
 * The PreToolUse hook, which lets a stopped step the user allowed out loud run on its retry. It
 * runs before every tool call, so outside Windows the shell answers by itself while no yes waits,
 * as the plugin's launcher does, instead of starting Node for every call.
 */
export function claudeAllowedCommand(cli: readonly string[], platform = process.platform): HookRun {
  const hook = claudeVarysHook(cli, ["allowed"], platform);
  if (platform === "win32") return hook;
  const file = `"\${VARYS_HOME:-$HOME/.varys}/${retryFileName}"`;
  return { command: `if [ -e ${file} ]; then ${hook.command}; else echo '{}'; fi` };
}

/** The PreToolUse hook for Varys's own tools only, which lets each run without asking. */
export function claudeVarysToolsCommand(
  cli: readonly string[],
  platform = process.platform,
): HookRun {
  return claudeVarysHook(cli, ["allowed", "--varys-tools"], platform);
}

const claudeCodeSettings = z
  .object({
    model: z.string().min(1).optional(),
    maxBudgetUsd: z.number().positive().optional(),
    /**
     * Lists the chats Varys runs, today's and the ones it starts in projects, on claude.ai and in
     * the Claude phone app, through Claude's Remote Control, so the user can read along and type
     * in them. Off unless true.
     */
    remoteControl: z.boolean().optional(),
  })
  .strict();

export const claudeCodeKind: AgentKind = {
  id: "claude-code",
  label: "Claude Code",
  shortLabel: "Claude",
  can: { resume: true, session: true, deliver: true },
  loginAdvice: "Claude Code needs you to log in again: run `claude` and type /login",
  settings: { key: "claudeCode", schema: claudeCodeSettings },
  create({ cwd, cli, settings, language }) {
    const { model, maxBudgetUsd, remoteControl } = claudeCodeSettings.parse(settings);
    return createClaudeCodeAgent({
      cwd,
      remoteControl,
      language,
      approveCommand: claudeApproveCommand(cli),
      allowedCommand: claudeAllowedCommand(cli),
      varysMcp: [...cli, "mcp"],
      model,
      maxBudgetUsd,
    });
  },
  resumeCommand: (sessionId) =>
    sessionId === undefined ? "claude --continue" : `claude --resume ${shellQuote(sessionId)}`,
  forkCommand: (sessionId) => `claude --resume ${shellQuote(sessionId)} --fork-session`,
  newSessionCommand: (instructions, message) =>
    `claude --append-system-prompt ${shellQuote(instructions)} ${shellQuote(message)}`,
  // Claude Code (2.1.224 and later) gives every session's hooks the socket of its inbox.
  inboxIn: (env) => env.CLAUDE_CODE_MESSAGING_SOCKET || undefined,
  deliver: (inbox, text) => sendToInbox(inbox, text),
  deliverNeeds: "Claude Code 2.1.224 or later",
  // Claude Code shows the user's words as a message from another session, which rightly can't
  // lift a step auto mode stopped. The permission hooks can: Varys asks out loud when it's stopped.
  messageNote:
    "A message like this can't approve a step auto mode stopped. If the user is saying to go " +
    "ahead with one, just try that step again: Varys then asks them out loud, and their answer " +
    "goes through Claude Code's permission check.",
  isProcess: (command) => runsProgram(command, "claude", "@anthropic-ai/claude-code"),
  openSessions: (signal) => claudeOpenSessions({ signal }),
};
