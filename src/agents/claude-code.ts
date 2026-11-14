import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { retryFileName } from "../core/paths.js";
import type { Agent } from "../core/providers.js";
import { type ClaudeCodeOptions, claudeCodeArgs, claudeCodePrompt } from "./claude-args.js";
import { startClaudeBackground } from "./claude-background.js";
import {
  claudeCodeAvailability,
  claudeCodeReply,
  claudeToolCalls,
  createClaudeAnswerReader,
} from "./claude-output.js";
import { openClaudeCodeSession } from "./claude-session.js";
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
    ...(options.killGraceMs === undefined ? {} : { killGraceMs: options.killGraceMs }),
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
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.approveCommand === undefined ? {} : { approveCommand: options.approveCommand }),
        ...(options.allowedCommand === undefined ? {} : { allowedCommand: options.allowedCommand }),
        ...(options.remoteControl === undefined ? {} : { remoteControl: options.remoteControl }),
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
        env: agentEnvironment(baseEnv, request.runId, {
          // Without this, `claude -p` can wait up to 10 minutes for background work after a turn.
          CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "5000",
        }),
        input: claudeCodePrompt(request),
        timeoutMs: request.timeoutMs,
        ...(signal === undefined ? {} : { signal }),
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
 * Quotes one word of a hook command, which Claude Code runs through a shell. Outside Windows in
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
 * The PermissionRequest hook, which answers "Allow?" with what the user says, and the
 * PermissionDenied hook, which asks about a step auto mode stopped.
 */
export function claudeApproveCommand(cli: readonly string[]): string {
  return [...cli, "approve"].map((part) => hookQuote(part)).join(" ");
}

/**
 * The PreToolUse hook, which lets a stopped step the user allowed out loud run on its retry. It
 * runs before every tool call, so outside Windows the shell answers by itself while no yes waits,
 * as the plugin's launcher does, instead of starting Node for every call.
 */
export function claudeAllowedCommand(cli: readonly string[], platform = process.platform): string {
  const command = [...cli, "allowed"].map((part) => hookQuote(part, platform)).join(" ");
  if (platform === "win32") return command;
  const file = `"\${VARYS_HOME:-$HOME/.varys}/${retryFileName}"`;
  return `if [ -e ${file} ]; then ${command}; else echo '{}'; fi`;
}

const claudeCodeSettings = z
  .object({
    model: z.string().min(1).exactOptional(),
    maxBudgetUsd: z.number().positive().exactOptional(),
    /**
     * Lists the chats Varys runs, today's and the ones it starts in projects, on claude.ai and in
     * the Claude phone app, through Claude's Remote Control, so the user can read along and type
     * in them. Off unless true.
     */
    remoteControl: z.boolean().exactOptional(),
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
      ...(remoteControl === undefined ? {} : { remoteControl }),
      ...(language === undefined ? {} : { language }),
      approveCommand: claudeApproveCommand(cli),
      allowedCommand: claudeAllowedCommand(cli),
      varysMcp: [...cli, "mcp"],
      ...(model === undefined ? {} : { model }),
      ...(maxBudgetUsd === undefined ? {} : { maxBudgetUsd }),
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
  isProcess: (command) => runsProgram(command, "claude", "@anthropic-ai/claude-code"),
};
