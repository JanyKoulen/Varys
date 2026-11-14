import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type {
  Agent,
  AgentAvailability,
  AgentReply,
  AgentRequest,
  TokenUsage,
} from "../core/providers.js";
import { openCodexSession } from "./codex-session.js";
import { agentEnvironment } from "./environment.js";
import { checkEditPath, checkImage, checkName } from "./grants.js";
import type { AgentKind } from "./kind.js";
import {
  type CommandResult,
  consumeLines,
  runCommand,
  runsProgram,
  shellQuote,
} from "./process.js";
import {
  clampSpoken,
  classifyFailure,
  outputTail,
  parseStructuredReply,
  replyInstructionsIn,
  replyJsonSchema,
} from "./reply.js";
import { summarizeToolInput } from "./tool-summary.js";

export interface CodexOptions {
  /** The agent's working folder. */
  cwd: string;
  command?: string;
  /** Arguments placed before Varys's own, e.g. a script path when `command` is node. */
  commandArgs?: string[];
  model?: string;
  env?: NodeJS.ProcessEnv;
  killGraceMs?: number;
  /** The language spoken answers are written in, by name; English when unset. */
  language?: string;
}

export interface CodexFiles {
  schemaPath: string;
  outputPath: string;
}

export type CodexArgs = { ok: true; args: string[] } | { ok: false; reason: string };

/** What a run's grants come to in Codex's terms. */
export interface CodexPolicy {
  /** Unset leaves the sandbox to the user's own Codex config. */
  sandbox?: "read-only" | "workspace-write";
  /** Unset leaves web search to the user's own Codex config. */
  webSearch?: "live" | "disabled";
  /** Config overrides, as `-c` takes them: dotted keys and TOML-like values. */
  config: Record<string, unknown>;
}

/**
 * Turns grants into Codex settings. Codex has no per-tool allowlist: its sandbox is the
 * boundary. Every run may read files and run read-only commands; an edit grant switches the
 * whole working folder to writable. A user grant leaves the sandbox and web search to the
 * user's own Codex config. Grants it can't express (shell prefixes, the browser) are refused
 * rather than widened.
 */
export function codexPolicy(
  tools: AgentRequest["tools"],
): { ok: true; policy: CodexPolicy } | { ok: false; reason: string } {
  let sandbox: CodexPolicy["sandbox"];
  let web = false;
  let user = false;
  const config: Record<string, unknown> = {};

  for (const grant of tools) {
    switch (grant.kind) {
      case "user":
        user = true;
        break;
      case "read":
        break;
      case "edit":
        for (const path of grant.paths) {
          const problem = checkEditPath(path);
          if (problem !== undefined) {
            return { ok: false, reason: problem };
          }
        }
        sandbox = "workspace-write";
        break;
      case "shell":
        return {
          ok: false,
          reason: `Codex can't limit a run to "${grant.prefix.join(" ")}" commands`,
        };
      case "mcp": {
        const problem = checkName("MCP server", grant.server);
        if (problem !== undefined) {
          return { ok: false, reason: problem };
        }
        if (grant.tools !== undefined) {
          const badTool = grant.tools.map((tool) => checkName("MCP tool", tool)).find(Boolean);
          if (badTool !== undefined) {
            return { ok: false, reason: badTool };
          }
          config[`mcp_servers.${grant.server}.enabled_tools`] = grant.tools;
        }
        break;
      }
      case "web":
        web = true;
        break;
      case "browser":
        return { ok: false, reason: "Codex has no browser control" };
    }
  }

  const policy: CodexPolicy = { config };
  const mode = sandbox ?? (user ? undefined : "read-only");
  if (mode !== undefined) policy.sandbox = mode;
  if (web || !user) policy.webSearch = web ? "live" : "disabled";
  return { ok: true, policy };
}

/** Builds the `codex exec` arguments, from the grants as `codexPolicy` reads them. */
export function codexArgs(
  request: AgentRequest,
  options: Pick<CodexOptions, "cwd" | "model">,
  files: CodexFiles,
): CodexArgs {
  const read = codexPolicy(request.tools);
  if (!read.ok) return read;
  const { policy } = read;
  const mcpConfig = Object.entries(policy.config).flatMap(([key, value]) => [
    "-c",
    `${key}=${JSON.stringify(value)}`,
  ]);

  const images = request.images ?? [];
  for (const image of images) {
    const problem = checkImage(image, options.cwd);
    if (problem !== undefined) {
      return { ok: false, reason: problem };
    }
  }

  // `--image` takes several values, so images go first and an option always follows them.
  const shared = [
    ...images.flatMap((image) => ["--image", image]),
    "--json",
    "--skip-git-repo-check",
    "--output-schema",
    files.schemaPath,
    "--output-last-message",
    files.outputPath,
    "-c",
    'approval_policy="never"',
    ...(policy.webSearch === undefined ? [] : ["-c", `web_search="${policy.webSearch}"`]),
    ...mcpConfig,
  ];
  if (!request.persist) {
    shared.push("--ephemeral");
  }
  const model = request.model ?? options.model;
  if (model !== undefined) {
    shared.push("--model", model);
  }

  // `exec resume` doesn't accept --cd or --sandbox, so they go before the subcommand.
  const parent = ["exec", "--cd", options.cwd];
  if (policy.sandbox !== undefined) {
    parent.push("--sandbox", policy.sandbox);
  }
  if (request.resumeSessionId !== undefined) {
    return { ok: true, args: [...parent, "resume", ...shared, request.resumeSessionId, "-"] };
  }
  return { ok: true, args: [...parent, ...shared] };
}

export function codexPrompt(request: AgentRequest, language?: string): string {
  return `${request.prompt}\n\n${replyInstructionsIn(language)}`;
}

interface CodexEvents {
  threadId?: string;
  failure?: string;
  usage?: TokenUsage;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

const codexNonTools = new Set(["agent_message", "reasoning", "error", "user_message", "todo_list"]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * An MCP call's tool, named the way Claude names it, `mcp__<server>__<tool>`, in `codex exec`
 * runs and sessions alike: Varys tells its own tools and a task's connectors apart by it.
 */
export function codexMcpToolName(item: Record<string, unknown>): string {
  const server = typeof item.server === "string" ? item.server : "mcp";
  const tool = typeof item.tool === "string" ? item.tool : "tool";
  return `mcp__${server}__${tool}`;
}

/** The tool call one Codex `--json` line starts, with a short summary of its input. */
export function codexToolCall(line: string): { name: string; input?: string } | undefined {
  const name = codexToolName(line);
  if (name === undefined) return undefined;
  const item = asRecord(asRecord(JSON.parse(line))?.item);
  const input = summarizeToolInput(item?.command ?? item?.arguments ?? item?.query);
  return { name, ...(input === undefined ? {} : { input }) };
}

/** The tool name in one Codex `--json` line, if that line starts a tool call. */
export function codexToolName(line: string): string | undefined {
  if (!line.startsWith("{")) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  const event = asRecord(parsed);
  if (event?.type !== "item.started") {
    return undefined;
  }
  const item = asRecord(event.item);
  if (item === undefined || typeof item.type !== "string" || codexNonTools.has(item.type)) {
    return undefined;
  }
  if (item.type === "mcp_tool_call") {
    return codexMcpToolName(item);
  }
  if (item.type === "command_execution") {
    return "shell";
  }
  if (item.type === "web_search") {
    return "web_search";
  }
  return item.type;
}

function readEvents(stdout: string): CodexEvents {
  const events: CodexEvents = {};
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) {
      continue;
    }
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof event !== "object" || event === null || !("type" in event)) {
      continue;
    }
    if (event.type === "thread.started" && "thread_id" in event) {
      if (typeof event.thread_id === "string") {
        events.threadId = event.thread_id;
      }
    } else if (event.type === "turn.failed" && "error" in event) {
      const error = event.error;
      if (typeof error === "object" && error !== null && "message" in error) {
        events.failure = String(error.message);
      }
    } else if (event.type === "error" && "message" in event) {
      events.failure = String(event.message);
    } else if (event.type === "turn.completed" && "usage" in event) {
      // Codex counts cached input inside input_tokens.
      const usage = asRecord(event.usage) ?? {};
      const cached = count(usage.cached_input_tokens);
      const sofar = events.usage ?? { inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
      events.usage = {
        inputTokens: sofar.inputTokens + Math.max(0, count(usage.input_tokens) - cached),
        cachedTokens: sofar.cachedTokens + cached,
        outputTokens: sofar.outputTokens + count(usage.output_tokens),
      };
    }
  }
  return events;
}

export function codexReply(result: CommandResult, lastMessage: string | undefined): AgentReply {
  if (result.spawnError !== undefined) {
    const missing = result.spawnError.code === "ENOENT";
    return {
      ok: false,
      spoken: "",
      error: "unavailable",
      detail: missing ? "codex was not found on PATH" : result.spawnError.message,
    };
  }
  if (result.aborted) {
    return { ok: false, spoken: "", error: "cancelled" };
  }
  if (result.timedOut) {
    return { ok: false, spoken: "", error: "timeout" };
  }

  const events = readEvents(result.stdout);
  const reply: AgentReply = { ok: false, spoken: "" };
  if (events.threadId !== undefined) {
    reply.sessionId = events.threadId;
  }
  if (events.usage !== undefined) {
    reply.usage = events.usage;
  }

  if (events.failure !== undefined || result.exitCode !== 0 || lastMessage === undefined) {
    const output = events.failure ?? `${result.stderr}\n${result.stdout}`;
    reply.error = classifyFailure(output);
    reply.detail = `codex exited with ${result.exitCode ?? result.signal}: ${outputTail(output)}`;
    return reply;
  }

  const structured = parseStructuredReply(lastMessage);
  if (structured !== undefined) {
    reply.ok = structured.ok;
    reply.spoken = clampSpoken(structured.spoken);
  } else {
    reply.ok = lastMessage.trim() !== "";
    reply.spoken = clampSpoken(lastMessage);
  }
  return reply;
}

export function codexAvailability(result: CommandResult): AgentAvailability {
  if (result.spawnError !== undefined) {
    return {
      ok: false,
      reason:
        result.spawnError.code === "ENOENT"
          ? "Codex is not installed or not on PATH"
          : result.spawnError.message,
    };
  }
  if (result.timedOut) {
    return { ok: false, reason: "codex login status did not answer in time" };
  }
  return result.exitCode === 0
    ? { ok: true }
    : { ok: false, reason: "Codex is not logged in; run `codex login`" };
}

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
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
    ...(options.killGraceMs === undefined ? {} : { killGraceMs: options.killGraceMs }),
  };

  return {
    name: "codex",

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
        const built = codexArgs(request, options, files);
        if (!built.ok) {
          return { ok: false, spoken: "", error: "denied", detail: built.reason };
        }
        await writeFile(files.schemaPath, JSON.stringify(replyJsonSchema));
        let lines = "";
        const watch = request.onProgress;
        const result = await runCommand(command, [...prefix, ...built.args], {
          ...commandOptions,
          env: agentEnvironment(baseEnv, request.runId),
          input: codexPrompt(request, options.language),
          timeoutMs: request.timeoutMs,
          ...(signal === undefined ? {} : { signal }),
          ...(watch === undefined
            ? {}
            : {
                onSpawn: () => watch({ type: "started" }),
                onStdout: (chunk) => {
                  lines = consumeLines(lines, chunk.toString("utf8"), (line) => {
                    const call = codexToolCall(line);
                    if (call !== undefined) watch({ type: "tool", ...call });
                  });
                },
              }),
        });
        return codexReply(result, await readIfPresent(files.outputPath));
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
  };
}

const codexSettings = z.object({ model: z.string().min(1).optional() }).strict();

export const codexKind: AgentKind = {
  id: "codex",
  label: "Codex",
  shortLabel: "Codex",
  // Its sessions have no inbox Varys can write the user's words to.
  can: { resume: true, session: true, deliver: false },
  loginAdvice: "Codex needs you to log in again: run `codex login`",
  settings: { key: "codex", schema: codexSettings },
  create({ cwd, settings, language }) {
    const { model } = codexSettings.parse(settings);
    return createCodexAgent({
      cwd,
      ...(model === undefined ? {} : { model }),
      ...(language === undefined ? {} : { language }),
    });
  },
  resumeCommand: (sessionId) =>
    sessionId === undefined ? "codex resume --last" : `codex resume ${shellQuote(sessionId)}`,
  // Codex has no flag for extra instructions, so they open the first message.
  isProcess: (command) => runsProgram(command, "codex", "@openai/codex"),
  newSessionCommand: (instructions, message) =>
    `codex ${shellQuote(`${instructions}\n\n${message}`)}`,
};
