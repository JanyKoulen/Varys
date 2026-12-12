import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import type { Agent } from "../core/providers.js";
import { errorCode } from "../core/unknown.js";
import { hookQuote } from "./claude-code.js";
import {
  type CodexFiles,
  type CodexOptions,
  codexArgs,
  codexModel,
  codexPrompt,
  codexRunHooks,
  registeredCodexServers,
} from "./codex-args.js";
import { runHookTrust, sessionHooks } from "./codex-hooks.js";
import { codexInbox, sendToCodex } from "./codex-inbox.js";
import { codexAvailability, codexReply, codexToolCall } from "./codex-output.js";
import { openCodexSession } from "./codex-session.js";
import { codexOpenSessions } from "./codex-sessions.js";
import { agentEnvironment } from "./environment.js";
import type { AgentKind } from "./kind.js";
import { consumeLines, runCommand, runsProgram, shellQuote } from "./process.js";
import { replyJsonSchema } from "./reply.js";

// Codex as an agent kind: one-off runs and sessions. How it is started is in codex-args.ts,
// how its output is read in codex-output.ts.

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

export function createCodexAgent(options: CodexOptions): Agent {
  const command = options.command ?? "codex";
  const prefix = options.commandArgs ?? [];
  const baseEnv = options.env ?? process.env;
  const commandOptions = {
    cwd: options.cwd,
    killGraceMs: options.killGraceMs,
  };

  return {
    name: "codex",
    asksAloud: options.approveCommand !== undefined,

    openSession: (session) => openCodexSession(options, session),

    async available() {
      // Only asks the CLI; Varys never reads Codex's credential files.
      const result = await runCommand(command, [...prefix, "login", "status"], {
        ...commandOptions,
        env: baseEnv,
        timeoutMs: 15_000,
      });
      return codexAvailability(result);
    },

    async run(request, signal) {
      const scratch = await mkdtemp(join(tmpdir(), "varys-codex-"));
      try {
        const files: CodexFiles = {
          schemaPath: join(scratch, "reply-schema.json"),
          outputPath: join(scratch, "last-message.txt"),
        };
        // A run with the user's tools asks out loud before ask-first steps, through a hook of its
        // own that Codex runs once trusted: Codex says how, for the Codex installed now.
        const wanted = codexRunHooks(request.tools, options.approveCommand);
        const env = agentEnvironment(baseEnv, request);
        const trust =
          wanted.length === 0
            ? undefined
            : await runHookTrust({ command, commandArgs: prefix, env, cwd: options.cwd }, wanted);
        const hooks = trust === undefined ? {} : { ...sessionHooks(wanted), "hooks.state": trust };
        const built = codexArgs(request, options, files, registeredCodexServers(baseEnv), hooks);
        if (!built.ok) {
          return { ok: false, spoken: "", error: "denied", detail: built.reason };
        }
        await writeFile(files.schemaPath, JSON.stringify(replyJsonSchema));
        let lines = "";
        // Keeps a character cut between two reads until its last byte comes.
        const decoder = new StringDecoder("utf8");
        const watch = request.onProgress;
        const result = await runCommand(command, [...prefix, ...built.args], {
          ...commandOptions,
          env,
          input: codexPrompt(request, options.language, trust !== undefined),
          timeoutMs: request.timeoutMs,
          signal,
          ...(watch === undefined
            ? {}
            : {
                onSpawn: () => watch({ type: "started" }),
                onStdout: (chunk) => {
                  lines = consumeLines(lines, decoder.write(chunk), (line) => {
                    const call = codexToolCall(line);
                    if (call !== undefined) watch({ type: "tool", ...call });
                  });
                },
              }),
        });
        const reply = codexReply(result, await readIfPresent(files.outputPath));
        const model = codexModel(request.model, options.model);
        if (reply.error === "model" && model !== undefined) reply.model = model;
        return reply;
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
  };
}

/**
 * Codex's PermissionRequest hook, `varys approve --source codex`, which asks "Allow?" out loud.
 * Codex runs a hook's command through a shell.
 */
export function codexApproveCommand(cli: readonly string[]): string {
  return [...cli, "approve", "--source", "codex"].map((part) => hookQuote(part)).join(" ");
}

const codexSettings = z.object({ model: z.string().min(1).optional() }).strict();

export const codexKind: AgentKind = {
  id: "codex",
  label: "Codex",
  shortLabel: "Codex",
  can: { resume: true, session: true, deliver: true },
  loginAdvice: "Codex needs you to log in again: run `codex login`",
  settings: { key: "codex", schema: codexSettings },
  create({ cwd, cli, settings, language }) {
    const { model } = codexSettings.parse(settings);
    return createCodexAgent({
      cwd,
      approveCommand: codexApproveCommand(cli),
      varysMcp: [...cli, "mcp"],
      model,
      language,
    });
  },
  resumeCommand: (sessionId) =>
    sessionId === undefined ? "codex resume --last" : `codex resume ${shellQuote(sessionId)}`,
  // A session takes the user's words through `codex queue`, by its thread id.
  inboxIn: (_env, sessionId) => codexInbox(sessionId),
  deliver: (inbox, text) => sendToCodex(inbox, text),
  deliverNeeds: "Codex 0.149 or later",
  isProcess: (command) => runsProgram(command, "codex", "@openai/codex"),
  openSessions: (signal) => codexOpenSessions({ signal }),
  // Codex has no flag for extra instructions, so they open the first message.
  newSessionCommand: (instructions, message) =>
    `codex ${shellQuote(`${instructions}\n\n${message}`)}`,
};
