import { relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { retryFileName } from "../core/paths.js";
import type {
  Agent,
  AgentAvailability,
  AgentReply,
  AgentRequest,
  TokenUsage,
  ToolGrant,
} from "../core/providers.js";
import { profileFileName } from "../memory/profile.js";
import { startClaudeBackground } from "./claude-background.js";
import { varysPluginId } from "./claude-plugin.js";
import { openClaudeCodeSession } from "./claude-session.js";
import { agentEnvironment } from "./environment.js";
import { checkEditPath, checkImage, checkName, checkShellPrefix } from "./grants.js";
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
  createSpokenFieldReader,
  errorText,
  outputTail,
  parseStructuredReply,
  replyInstructionsIn,
  replyJsonSchema,
} from "./reply.js";
import { sendToInbox } from "./session-inbox.js";
import { summarizeToolInput } from "./tool-summary.js";

const varysTools = ["say", "ask", "look", "now", "watch", "when", "learn", "open_chat"];

/**
 * Claude Code's own tools for listing the user's other sessions and messaging them. Varys's runs
 * pass work on only through Varys, which knows which chat the user means and says where it went:
 * with these, a run that couldn't do something handed it to whichever chat it found open.
 */
export const otherSessionTools = ["ListAgents", "SendMessage"];

/**
 * Actions that are hard to take back. Auto mode lets most tool calls run on its own judgement,
 * so these are always asked out loud, whatever the user's own allow rules say.
 */
export const askFirstRules = [
  // Sending
  "mcp__*__send*",
  "mcp__*__reply*",
  "mcp__*__forward*",
  "mcp__*__post*",
  // Deleting
  "Bash(rm *)",
  "Bash(rmdir *)",
  "mcp__*__delete*",
  "mcp__*__trash*",
  "mcp__*__remove*",
  // Pushing
  "Bash(git push *)",
  "mcp__*__push*",
  "mcp__*__merge*",
  // Paying
  "mcp__*__pay*",
  "mcp__*__purchase*",
  "mcp__*__checkout*",
];

export interface ClaudeCodeOptions {
  /** The agent's working folder. */
  cwd: string;
  command?: string;
  /** Arguments placed before Varys's own, e.g. a script path when `command` is node. */
  commandArgs?: string[];
  model?: string;
  maxBudgetUsd?: number;
  /**
   * The command for Claude Code's PermissionRequest and PermissionDenied hooks (`varys approve`),
   * which asks the user out loud. Without it, ask-first tools are denied in runs with the user's
   * own settings.
   */
  approveCommand?: string;
  /**
   * The command for Claude Code's PreToolUse hook (`varys allowed`), which lets a step auto mode
   * stopped run when the user then allowed it out loud.
   */
  allowedCommand?: string;
  /**
   * The command that runs Varys's MCP server, e.g. `node main.js mcp`. Varys's runs get it with
   * its tools always loaded, so using `say` or `look` doesn't first cost a ToolSearch step.
   */
  varysMcp?: readonly string[];
  env?: NodeJS.ProcessEnv;
  killGraceMs?: number;
  /** The language spoken answers are written in, by name; English when unset. */
  language?: string;
  /**
   * Whether the chats Varys shows, today's and the ones it starts in projects, are also listed
   * on claude.ai and in the Claude phone app, through Claude's Remote Control. Off unless turned
   * on; it needs a Claude subscription, not an API key. The desktop app lists a chat only once
   * it is opened there.
   */
  remoteControl?: boolean;
}

const chromeServer = "mcp__claude-in-chrome";
// Listed by name because a server-wide rule alone did not cover it in headless runs.
const chromeSensitiveTools = ["javascript_tool"];

export type ClaudeArgs = { ok: true; args: string[] } | { ok: false; reason: string };

/**
 * Sending to people and paying, however it is done: auto mode's check stops these even when the
 * user asked for them, so Varys asks out loud before each one, as the ask-first rules do for the
 * tools named for them. The words of a request reach a background chat as a message from another
 * session, which the check rightly doesn't take as the user's, while the same words are the
 * user's own in Varys's day chat: without this, one chat sends at once and the other is stopped.
 * Read by auto mode's check as plain rules, after its own.
 */
export const askFirstChecks = [
  "Messaging People: sending a text message, email, chat message, photo or file to another person, or posting on social media, through any tool, app automation, script or browser. Each send needs the user's OK at the permission check, even when the user asked for it in the conversation. Code work (commits, pushes, pull requests, issue comments), writing a draft without sending it, and controlling apps or media on the user's own computer are not covered.",
  "Payments: completing a purchase, order, payment or money transfer, through any tool, script or browser. Each one needs the user's OK at the permission check, even when the user asked for it in the conversation. Adding to a cart or filling in a form without submitting it is not covered.",
];

export interface AskFirstHooks {
  /** `varys approve`, for PermissionRequest and PermissionDenied. */
  approve: string;
  /** `varys allowed`, for PreToolUse. */
  allowed?: string;
}

/**
 * The `--settings` for a run with the user's own rules: the ask-first rules and checks, and the
 * hooks that ask them out loud. They are the same hooks as in the user's settings, which Claude
 * Code then runs only once.
 */
export function askFirstSettings(hooks: AskFirstHooks | undefined): string {
  return JSON.stringify(askFirst(hooks));
}

function askFirst(hooks: AskFirstHooks | undefined): Record<string, unknown> {
  const command = (line: string, timeout: number) => [
    { hooks: [{ type: "command", command: line, timeout }] },
  ];
  return {
    permissions: { ask: askFirstRules },
    autoMode: { hard_deny: ["$defaults", ...askFirstChecks] },
    ...(hooks === undefined
      ? {}
      : {
          hooks: {
            PermissionRequest: command(hooks.approve, 600),
            PermissionDenied: command(hooks.approve, 600),
            ...(hooks.allowed === undefined ? {} : { PreToolUse: command(hooks.allowed, 10) }),
          },
        }),
  };
}

/** A Varys run with the user's own rules: theirs, and no handing work to their other sessions. */
function ownRunSettings(hooks: AskFirstHooks | undefined): Record<string, unknown> {
  const settings = askFirst(hooks);
  return {
    ...settings,
    permissions: { ...(settings.permissions as object), deny: otherSessionTools },
  };
}

/** The hooks a run gets from its options, if it has the approve hook. */
export function askFirstHooks(
  options: Pick<ClaudeCodeOptions, "approveCommand" | "allowedCommand">,
): AskFirstHooks | undefined {
  if (options.approveCommand === undefined) return undefined;
  return {
    approve: options.approveCommand,
    ...(options.allowedCommand === undefined ? {} : { allowed: options.allowedCommand }),
  };
}

interface Permissions {
  builtIn: Set<string>;
  allowed: string[];
  chrome: boolean;
  /** The user's own settings decide which tools exist and which run. */
  user: boolean;
}

function translateGrant(grant: ToolGrant, permissions: Permissions): string | undefined {
  const { builtIn, allowed } = permissions;
  switch (grant.kind) {
    case "user":
      permissions.user = true;
      // Claude in Chrome is one of the user's own tools. Auto mode judges each use of it.
      permissions.chrome = true;
      // Varys's own tools are how a voice run talks to the user; they never need asking.
      allowed.push(...varysTools.map((tool) => `mcp__varys__${tool}`));
      // Finding a tool or loading a skill does nothing by itself; what they lead to still asks.
      allowed.push("ToolSearch", "Skill");
      // Keeping Varys's profile of the user up to date shouldn't need asking either. Write
      // too: the profile starts as an empty file, which an edit has nothing to anchor on.
      allowed.push(
        `Read(memory/${profileFileName})`,
        `Edit(memory/${profileFileName})`,
        `Write(memory/${profileFileName})`,
      );
      return undefined;
    case "read":
      for (const tool of ["Read", "Glob", "Grep"]) {
        builtIn.add(tool);
      }
      // Read rules also cover Glob and Grep.
      allowed.push("Read(./**)");
      return undefined;
    case "edit":
      for (const path of grant.paths) {
        const problem = checkEditPath(path);
        if (problem !== undefined) {
          return problem;
        }
        // Edit rules cover every built-in tool that writes files, and Claude must read a file
        // before it may edit it.
        allowed.push(`Read(${path})`, `Edit(${path})`);
      }
      for (const tool of ["Read", "Edit", "Write"]) {
        builtIn.add(tool);
      }
      return undefined;
    case "shell": {
      const problem = checkShellPrefix(grant.prefix);
      if (problem !== undefined) {
        return problem;
      }
      const command = grant.prefix.join(" ");
      builtIn.add("Bash");
      allowed.push(`Bash(${command})`, `Bash(${command} *)`);
      return undefined;
    }
    case "mcp": {
      const problem = checkName("MCP server", grant.server);
      if (problem !== undefined) {
        return problem;
      }
      if (grant.tools === undefined) {
        allowed.push(`mcp__${grant.server}`);
        return undefined;
      }
      for (const tool of grant.tools) {
        const toolProblem = checkName("MCP tool", tool);
        if (toolProblem !== undefined) {
          return toolProblem;
        }
        allowed.push(`mcp__${grant.server}__${tool}`);
      }
      return undefined;
    }
    case "web":
      for (const tool of ["WebFetch", "WebSearch"]) {
        builtIn.add(tool);
        allowed.push(tool);
      }
      return undefined;
    case "browser": {
      permissions.chrome = true;
      const tools = grant.tools;
      if (tools === undefined) {
        allowed.push(
          chromeServer,
          ...chromeSensitiveTools.map((tool) => `${chromeServer}__${tool}`),
        );
        return undefined;
      }
      for (const tool of tools) {
        const problem = checkName("browser tool", tool);
        if (problem !== undefined) {
          return problem;
        }
        allowed.push(`${chromeServer}__${tool}`);
      }
      return undefined;
    }
  }
}

/**
 * Builds the `claude -p` arguments. The prompt goes to stdin: `--allowedTools` takes a variable
 * number of values and would swallow a trailing positional prompt.
 */
export function claudeCodeArgs(
  request: AgentRequest,
  options: Pick<
    ClaudeCodeOptions,
    "cwd" | "model" | "maxBudgetUsd" | "approveCommand" | "allowedCommand" | "varysMcp" | "language"
  >,
): ClaudeArgs {
  const permissions: Permissions = {
    builtIn: new Set(),
    allowed: [],
    chrome: false,
    user: false,
  };
  for (const grant of request.tools) {
    const problem = translateGrant(grant, permissions);
    if (problem !== undefined) {
      return { ok: false, reason: problem };
    }
  }
  for (const image of request.images ?? []) {
    const problem = checkImage(image, options.cwd);
    if (problem !== undefined) {
      return { ok: false, reason: problem };
    }
    permissions.builtIn.add("Read");
    permissions.allowed.push(`Read(${relative(options.cwd, image).split(sep).join("/")})`);
  }

  // Streaming is only for timing a run or hearing its answer as it is written. One JSON result
  // stays the normal path.
  const streaming = request.onProgress !== undefined || request.onText !== undefined;
  const model = request.model ?? options.model;
  const args = [
    "-p",
    "--output-format",
    streaming ? "stream-json" : "json",
    "--json-schema",
    JSON.stringify(replyJsonSchema),
    "--append-system-prompt",
    replyInstructionsIn(options.language),
    // With the user's own rules, auto mode decides most tool calls and the ask-first rules are
    // asked out loud through Varys. Other runs get only what their grants allow, and nothing is
    // asked.
    ...(permissions.user
      ? ["--permission-mode", "auto"]
      : ["--permission-mode", "dontAsk", "--permission-prompts", "none"]),
    "--settings",
    JSON.stringify({
      // Varys gives its runs its own tools and hooks; the Varys plugin would add them twice.
      enabledPlugins: { [varysPluginId]: false },
      ...(permissions.user ? ownRunSettings(askFirstHooks(options)) : {}),
    }),
  ];
  if (!permissions.user) {
    // Only the built-in tools the grants need exist at all; MCP tools still need an allow rule.
    // With a user grant every tool exists.
    args.push("--tools", [...permissions.builtIn].sort().join(","));
  }
  if (!request.persist) {
    args.push("--no-session-persistence");
  }
  if (request.resumeSessionId !== undefined) {
    args.push("--resume", request.resumeSessionId);
    if (request.forkSession === true) args.push("--fork-session");
  }
  if (request.maxTurns !== undefined) {
    args.push("--max-turns", String(request.maxTurns));
  }
  if (options.maxBudgetUsd !== undefined) {
    args.push("--max-budget-usd", String(options.maxBudgetUsd));
  }
  if (model !== undefined) {
    args.push("--model", model);
  }
  if (streaming) {
    // Print mode refuses stream-json unless this is set.
    args.push("--verbose");
  }
  if (request.onText !== undefined) {
    args.push("--include-partial-messages");
  }
  if (permissions.chrome) {
    args.push("--chrome");
  }
  const [mcpCommand, ...mcpArgs] = options.varysMcp ?? [];
  if (mcpCommand !== undefined) {
    // Takes the place of the varys server the user registered, with the same command.
    args.push("--mcp-config", JSON.stringify(varysMcpConfig(mcpCommand, mcpArgs)));
  }
  const allowed = [...new Set(permissions.allowed)];
  if (allowed.length > 0) {
    args.push("--allowedTools", ...allowed);
  }
  return { ok: true, args };
}

/** Varys's MCP server with its tools always loaded, as Claude Code's MCP config takes it. */
export function varysMcpConfig(command: string, args: readonly string[]) {
  return {
    mcpServers: { varys: { type: "stdio", command, args: [...args], alwaysLoad: true } },
  };
}

export function claudeCodePrompt(request: AgentRequest): string {
  const images = request.images ?? [];
  if (images.length === 0) {
    return request.prompt;
  }
  const list = images.map((image) => `- ${image}`).join("\n");
  return `${request.prompt}\n\nCamera frames for this run (open them with the Read tool):\n${list}`;
}

interface ClaudeResult {
  type?: unknown;
  subtype?: unknown;
  is_error?: unknown;
  result?: unknown;
  structured_output?: unknown;
  session_id?: unknown;
  total_cost_usd?: unknown;
  usage?: unknown;
  permission_denials?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Token use from a result event's `usage`, if it has one. */
export function claudeUsage(value: unknown): TokenUsage | undefined {
  const usage = asRecord(value);
  if (usage === undefined) {
    return undefined;
  }
  return {
    inputTokens: count(usage.input_tokens) + count(usage.cache_creation_input_tokens),
    cachedTokens: count(usage.cache_read_input_tokens),
    outputTokens: count(usage.output_tokens),
  };
}

export interface ToolCall {
  name: string;
  /** A short summary of what the call does, e.g. the shell command. */
  input?: string;
}

/** Every tool call one Claude stream-json line starts, with a short summary of each input. */
export function claudeToolCalls(line: string): ToolCall[] {
  if (!line.startsWith("{")) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  const event = asRecord(parsed);
  // A partial message only repeats, piece by piece, a call its whole message reports.
  if (event?.type === "stream_event") {
    return [];
  }
  const content = event?.type === "assistant" ? asRecord(event.message)?.content : undefined;
  if (!Array.isArray(content)) {
    const name = claudeToolName(line);
    return name === undefined ? [] : [{ name }];
  }
  const calls: ToolCall[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (record?.type !== "tool_use" || typeof record.name !== "string") continue;
    const input = summarizeToolInput(record.input);
    calls.push({ name: record.name, ...(input === undefined ? {} : { input }) });
  }
  return calls;
}

/** The tool Claude Code gives the model for the `--json-schema` reply. */
const structuredOutputTool = "StructuredOutput";

/**
 * Follows `--include-partial-messages` lines and gives `onText` the reply's `spoken` text as
 * the model writes it. Only the main conversation's first structured reply is read.
 */
export function createClaudeAnswerReader(onText: (text: string) => void): (line: string) => void {
  let block: number | undefined;
  let done = false;
  const read = createSpokenFieldReader();
  return (line) => {
    if (done || !line.includes('"stream_event"')) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const event = asRecord(parsed);
    if (event?.parent_tool_use_id !== undefined && event.parent_tool_use_id !== null) {
      return;
    }
    const inner = asRecord(event?.event);
    const index = inner?.index;
    if (inner?.type === "content_block_start") {
      const started = asRecord(inner.content_block);
      if (started?.type === "tool_use" && started.name === structuredOutputTool) {
        block = typeof index === "number" ? index : undefined;
      }
      return;
    }
    if (block === undefined || index !== block) {
      return;
    }
    if (inner?.type === "content_block_stop") {
      done = true;
      return;
    }
    const delta = asRecord(inner?.delta);
    if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
      const text = read(delta.partial_json);
      if (text !== "") onText(text);
    }
  };
}

/** The tool name in one Claude stream-json line, if that line starts a tool call. */
export function claudeToolName(line: string): string | undefined {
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
  if (event === undefined) {
    return undefined;
  }
  if (event.type === "assistant") {
    const content = asRecord(event.message)?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        const record = asRecord(block);
        if (record?.type === "tool_use" && typeof record.name === "string") {
          return record.name;
        }
      }
    }
  }
  if (event.type === "stream_event") {
    const inner = asRecord(event.event);
    const block = asRecord(inner?.content_block);
    if (
      inner?.type === "content_block_start" &&
      block?.type === "tool_use" &&
      typeof block.name === "string"
    ) {
      return block.name;
    }
  }
  if ((event.type === "tool_use" || event.type === "tool_call") && typeof event.name === "string") {
    return event.name;
  }
  return undefined;
}

/**
 * The last result event in Claude's output, whether it printed only that (`json`) or every event
 * (`stream-json`). Without one, Claude stopped before it answered: why is in what it printed and
 * how it exited, not in whichever event came last.
 */
function findResult(stdout: string): ClaudeResult | undefined {
  let result: ClaudeResult | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    try {
      const event = asRecord(JSON.parse(trimmed));
      if (event?.type === "result") {
        result = event as ClaudeResult;
      }
    } catch {
      // Not a result line; keep looking.
    }
  }
  return result;
}

export function claudeCodeReply(result: CommandResult): AgentReply {
  if (result.spawnError !== undefined) {
    const missing = result.spawnError.code === "ENOENT";
    return {
      ok: false,
      spoken: "",
      error: "unavailable",
      detail: missing ? "claude was not found on PATH" : result.spawnError.message,
    };
  }
  if (result.aborted) {
    return { ok: false, spoken: "", error: "cancelled" };
  }
  if (result.timedOut) {
    return { ok: false, spoken: "", error: "timeout" };
  }

  const parsed = findResult(result.stdout);
  if (parsed === undefined) {
    const output = `${result.stderr}\n${result.stdout}`;
    return {
      ok: false,
      spoken: "",
      // In stream-json, stdout is the whole run, which can mention anything: read the error.
      error: classifyFailure(errorText(result.stderr, result.stdout)),
      detail: `claude exited with ${result.exitCode ?? result.signal}: ${outputTail(output)}`,
    };
  }

  const reply: AgentReply = { ok: false, spoken: "" };
  if (typeof parsed.session_id === "string") {
    reply.sessionId = parsed.session_id;
  }
  if (typeof parsed.total_cost_usd === "number") {
    reply.costUsd = parsed.total_cost_usd;
  }
  const usage = claudeUsage(parsed.usage);
  if (usage !== undefined) {
    reply.usage = usage;
  }
  const text = typeof parsed.result === "string" ? parsed.result : "";

  if (parsed.is_error === true || parsed.subtype !== "success") {
    const subtype = typeof parsed.subtype === "string" ? parsed.subtype : "unknown";
    reply.error = classifyFailure(text);
    reply.detail = `claude reported ${subtype}: ${outputTail(text)}`;
    return reply;
  }

  const structured = parseStructuredReply(parsed.structured_output) ?? parseStructuredReply(text);
  if (structured !== undefined) {
    reply.ok = structured.ok;
    reply.spoken = clampSpoken(structured.spoken);
  } else {
    reply.ok = text.trim() !== "";
    reply.spoken = clampSpoken(text);
  }
  if (Array.isArray(parsed.permission_denials) && parsed.permission_denials.length > 0) {
    reply.detail = `${parsed.permission_denials.length} tool call(s) were denied`;
  }
  return reply;
}

export function claudeCodeAvailability(result: CommandResult): AgentAvailability {
  if (result.spawnError !== undefined) {
    return {
      ok: false,
      reason:
        result.spawnError.code === "ENOENT"
          ? "Claude Code is not installed or not on PATH"
          : result.spawnError.message,
    };
  }
  if (result.timedOut) {
    return { ok: false, reason: "claude auth status did not answer in time" };
  }
  try {
    const status: unknown = JSON.parse(result.stdout);
    if (typeof status === "object" && status !== null && "loggedIn" in status) {
      return status.loggedIn === true
        ? { ok: true }
        : { ok: false, reason: "Claude Code is not logged in; run `claude` and log in" };
    }
  } catch {
    // Fall back to the exit code below.
  }
  return result.exitCode === 0
    ? { ok: true }
    : { ok: false, reason: "Claude Code is not logged in; run `claude` and log in" };
}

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
