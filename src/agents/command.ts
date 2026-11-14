import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import type { Agent, AgentAvailability, AgentReply, AgentRequest } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { agentEnvironment } from "./environment.js";
import type { AgentKind } from "./kind.js";
import { type CommandResult, runCommand, runsProgram } from "./process.js";
import {
  clampSpoken,
  classifyFailure,
  errorText,
  outputTail,
  parseStructuredReply,
} from "./reply.js";

// Any agent that runs from the command line, plugged in through config.json without code, e.g.
//
//   "agent": {
//     "default": "aider",
//     "custom": {
//       "aider": { "label": "Aider", "command": "aider", "args": ["--yes-always", "--message", "{prompt}"] }
//     }
//   }
//
// Varys runs the command in the agent's folder for each request and says the last paragraph it
// prints. Such an agent can't be limited to particular tools, so it only takes runs that use the
// user's own settings (`tools: [user]`), which is what voice requests use.

const placeholder = { prompt: "{prompt}", session: "{session}" } as const;

export const commandAgentSchema = z
  .object({
    /** Its name, shown and said, e.g. "Aider". The id when not set. */
    label: z.string().min(1).max(40).exactOptional(),
    /** The program to run, e.g. "aider", found on PATH, or a full path. */
    command: z.string().min(1),
    /** Its arguments. "{prompt}" stands for the request; without it, the request goes to stdin. */
    args: z.array(z.string()).default([]),
    /**
     * Arguments for a follow-up in the same session instead of `args`, with "{session}" for its
     * id, found in the output with `sessionPattern`. Without them, every request starts afresh.
     */
    resumeArgs: z.array(z.string()).exactOptional(),
    /** A regular expression whose first group is the session id in what the agent prints. */
    sessionPattern: z.string().min(1).exactOptional(),
    /** Arguments that check it is installed and signed in: it is ready when they exit with 0. */
    checkArgs: z.array(z.string()).default(["--version"]),
  })
  .strict()
  .superRefine((spec, context) => {
    if (spec.sessionPattern !== undefined) {
      try {
        new RegExp(spec.sessionPattern);
      } catch (error) {
        context.addIssue({
          code: "custom",
          path: ["sessionPattern"],
          message: `is not a regular expression: ${errorMessage(error)}`,
        });
      }
    }
    if (spec.resumeArgs !== undefined) {
      if (!spec.resumeArgs.some((arg) => arg.includes(placeholder.session))) {
        context.addIssue({
          code: "custom",
          path: ["resumeArgs"],
          message: `needs "${placeholder.session}" where the session id goes`,
        });
      }
      if (spec.sessionPattern === undefined) {
        context.addIssue({
          code: "custom",
          path: ["sessionPattern"],
          message: "is needed with resumeArgs, to find the session id in the output",
        });
      }
    }
  });

export type CommandAgentSpec = z.infer<typeof commandAgentSchema>;

/** What a command-line agent is told about the run, after the request. */
export const commandInstructions = [
  "You are running unattended for Varys, a voice assistant on the user's computer.",
  "Nobody is at the keyboard during this run. If you have Varys's MCP tools (look, say, ask),",
  "use them to see the room or talk to the user.",
  "End your output with your answer for the user as its last paragraph: it is read aloud word",
  "for word, so write it the way you would say it, short unless the user asked for detail, and",
  "without markdown, lists, links or file paths.",
].join(" ");

/** How to answer, in the language the user speaks with Varys when it isn't English. */
export function commandInstructionsIn(language?: string): string {
  return language === undefined
    ? commandInstructions
    : `${commandInstructions} The user speaks ${language} with Varys, so write that answer in ${language}.`;
}

/** The whole text sent to the agent: the request, its camera frames, and how to answer. */
export function commandPrompt(request: AgentRequest, language?: string): string {
  const images = request.images ?? [];
  const frames =
    images.length === 0
      ? ""
      : `\n\nCamera frames for this run:\n${images.map((image) => `- ${image}`).join("\n")}`;
  return `${request.prompt}${frames}\n\n${commandInstructionsIn(language)}`;
}

export type CommandArgs =
  | { ok: true; args: string[]; input: string | undefined }
  | { ok: false; reason: string };

/** The arguments for a request, with the prompt in place or on stdin. */
export function commandArgs(
  spec: CommandAgentSpec,
  request: AgentRequest,
  language?: string,
): CommandArgs {
  const label = spec.label ?? spec.command;
  const refused = request.tools.find((grant) => grant.kind !== "user");
  if (refused !== undefined || request.tools.length === 0) {
    return {
      ok: false,
      reason: `${label} runs with its own settings only, so it can't be limited to ${
        refused === undefined ? "no tools" : `the "${refused.kind}" tools`
      }; give the routine \`tools: [user]\``,
    };
  }
  const resume = request.resumeSessionId;
  const template =
    resume !== undefined && spec.resumeArgs !== undefined ? spec.resumeArgs : spec.args;
  const prompt = commandPrompt(request, language);
  const inArgs = template.some((arg) => arg.includes(placeholder.prompt));
  // One pass with a function, so the prompt goes in as written: a "$&" in it isn't a replacement
  // pattern, and a "{session}" in it isn't filled in.
  const values = { prompt, session: resume ?? "" };
  const args = template.map((arg) =>
    arg.replace(/\{(prompt|session)\}/g, (_, key: keyof typeof values) => values[key]),
  );
  return { ok: true, args, input: inArgs ? undefined : prompt };
}

/**
 * What to say from an agent's output: the `{"ok", "spoken"}` reply on its last line if it wrote
 * one, otherwise its last paragraph.
 */
export function spokenAnswer(output: string): { ok: boolean; spoken: string } {
  // Some agents colour their output even when it goes to a pipe.
  const text = stripVTControlCharacters(output).replace(/\r\n?/g, "\n").trim();
  const lastLine = text.split("\n").at(-1)?.trim() ?? "";
  const structured = lastLine.startsWith("{") ? parseStructuredReply(lastLine) : undefined;
  if (structured !== undefined) {
    return { ok: structured.ok, spoken: clampSpoken(structured.spoken) };
  }
  const paragraph = text.split(/\n\s*\n/).at(-1) ?? "";
  const spoken = clampSpoken(paragraph);
  return { ok: spoken !== "", spoken };
}

export function commandReply(result: CommandResult, spec: CommandAgentSpec): AgentReply {
  const label = spec.label ?? spec.command;
  if (result.spawnError !== undefined) {
    const missing = result.spawnError.code === "ENOENT";
    return {
      ok: false,
      spoken: "",
      error: "unavailable",
      detail: missing ? `${spec.command} was not found on PATH` : result.spawnError.message,
    };
  }
  if (result.aborted) return { ok: false, spoken: "", error: "cancelled" };
  if (result.timedOut) return { ok: false, spoken: "", error: "timeout" };

  const reply: AgentReply = { ok: false, spoken: "" };
  if (spec.sessionPattern !== undefined) {
    const found = new RegExp(spec.sessionPattern).exec(`${result.stdout}\n${result.stderr}`);
    const id = found?.[1] ?? found?.[0];
    if (id !== undefined && id !== "") reply.sessionId = id;
  }
  if (result.exitCode !== 0) {
    const output = `${result.stderr}\n${result.stdout}`;
    reply.error = classifyFailure(errorText(result.stderr, result.stdout));
    reply.detail = `${label} exited with ${result.exitCode ?? result.signal}: ${outputTail(output)}`;
    return reply;
  }
  const answer = spokenAnswer(result.stdout);
  reply.ok = answer.ok;
  reply.spoken = answer.spoken;
  return reply;
}

export function commandAvailability(
  result: CommandResult,
  spec: CommandAgentSpec,
): AgentAvailability {
  const label = spec.label ?? spec.command;
  if (result.spawnError !== undefined) {
    return {
      ok: false,
      reason:
        result.spawnError.code === "ENOENT"
          ? `${label} is not installed or not on PATH`
          : result.spawnError.message,
    };
  }
  if (result.timedOut) return { ok: false, reason: `${label} did not answer in time` };
  if (result.exitCode === 0) return { ok: true };
  const check = [spec.command, ...spec.checkArgs].join(" ");
  return {
    ok: false,
    reason: `\`${check}\` failed: ${outputTail(`${result.stderr}\n${result.stdout}`, 2)}`,
  };
}

export interface CommandAgentOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  killGraceMs?: number;
  /** The language spoken answers are written in, by name; English when unset. */
  language?: string;
}

/** Runs a command-line agent described in config.json. */
export function createCommandAgent(
  id: string,
  spec: CommandAgentSpec,
  options: CommandAgentOptions,
): Agent {
  const baseEnv = options.env ?? process.env;
  const commandOptions = {
    cwd: options.cwd,
    ...(options.killGraceMs === undefined ? {} : { killGraceMs: options.killGraceMs }),
  };
  return {
    name: id,

    async available() {
      const result = await runCommand(spec.command, spec.checkArgs, {
        ...commandOptions,
        env: agentEnvironment(baseEnv, `${id}-check`),
        timeoutMs: 15_000,
      });
      return commandAvailability(result, spec);
    },

    async run(request, signal) {
      const built = commandArgs(spec, request, options.language);
      if (!built.ok) return { ok: false, spoken: "", error: "denied", detail: built.reason };
      const watch = request.onProgress;
      const result = await runCommand(spec.command, built.args, {
        ...commandOptions,
        env: agentEnvironment(baseEnv, request.runId),
        ...(built.input === undefined ? {} : { input: built.input }),
        timeoutMs: request.timeoutMs,
        ...(signal === undefined ? {} : { signal }),
        ...(watch === undefined ? {} : { onSpawn: () => watch({ type: "started" }) }),
      });
      return commandReply(result, spec);
    },
  };
}

/** The contract for a command-line agent from config.json, under the id it has there. */
export function commandAgentKind(id: string, spec: CommandAgentSpec): AgentKind {
  const label = spec.label ?? id;
  return {
    id,
    label,
    shortLabel: label,
    can: { resume: spec.resumeArgs !== undefined, session: false, deliver: false },
    loginAdvice: `${label} needs you to log in again`,
    create: ({ cwd, language }) =>
      createCommandAgent(id, spec, { cwd, ...(language === undefined ? {} : { language }) }),
    isProcess: (command) => runsProgram(command, basename(spec.command)),
  };
}
