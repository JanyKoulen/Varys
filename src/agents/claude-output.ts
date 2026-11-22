import { defined } from "../core/defined.js";
import type { AgentAvailability, AgentReply, TokenUsage } from "../core/providers.js";
import { isRecord } from "../core/unknown.js";
import type { CommandResult } from "./process.js";
import {
  clampSpoken,
  classifyFailure,
  createSpokenFieldReader,
  outputTail,
  parseStructuredReply,
} from "./reply.js";
import { summarizeToolInput } from "./tool-summary.js";

// Reading what Claude Code prints: its stream-json lines as they come (tool calls, the answer
// being written, token use) and its final result, as Varys's AgentReply.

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
  return isRecord(value) ? value : undefined;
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

/** One line of Claude's stream-json output as an object; undefined for anything else. */
function parseLine(line: string): Record<string, unknown> | undefined {
  if (!line.startsWith("{")) return undefined;
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/** The tool calls an assistant message starts: its `tool_use` blocks. */
function toolUses(event: Record<string, unknown>): { name: string; input: unknown }[] {
  const content = event.type === "assistant" ? asRecord(event.message)?.content : undefined;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const record = asRecord(block);
    return record?.type === "tool_use" && typeof record.name === "string"
      ? [{ name: record.name, input: record.input }]
      : [];
  });
}

/** A tool call reported as an event of its own, as some Claude Code versions do. */
function toolEvent(event: Record<string, unknown>): string | undefined {
  return (event.type === "tool_use" || event.type === "tool_call") && typeof event.name === "string"
    ? event.name
    : undefined;
}

/** Every tool call one Claude stream-json line starts, with a short summary of each input. */
export function claudeToolCalls(line: string): ToolCall[] {
  const event = parseLine(line);
  // A partial message only repeats, piece by piece, a call its whole message reports.
  if (event === undefined || event.type === "stream_event") return [];
  if (event.type === "assistant") {
    return toolUses(event).map(({ name, input }) => ({
      name,
      ...defined({ input: summarizeToolInput(input) }),
    }));
  }
  const name = toolEvent(event);
  return name === undefined ? [] : [{ name }];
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
  const event = parseLine(line);
  if (event === undefined) return undefined;
  const first = toolUses(event)[0];
  if (first !== undefined) return first.name;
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
  return toolEvent(event);
}

/**
 * The last result event in Claude's output, whether it printed only that (`json`) or every event
 * (`stream-json`). Without one, Claude stopped before it answered: why is in what it printed and
 * how it exited, not in whichever event came last.
 */
function findResult(stdout: string): ClaudeResult | undefined {
  let result: ClaudeResult | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const event = parseLine(line.trim());
    if (event?.type === "result") result = event as ClaudeResult;
  }
  return result;
}

/** What an error event says: Claude Code's own, or one from the API it streams through. */
function errorOf(event: Record<string, unknown> | undefined): string | undefined {
  if (event?.type !== "error") return undefined;
  const error = event.error;
  if (typeof error === "string") return error;
  const message = asRecord(error)?.message ?? event.message;
  return typeof message === "string" ? message : "error";
}

/**
 * The errors in Claude's output, for a run that stopped before its result: error events, and
 * plain lines, which Claude prints only to say why it can't run. Every other event is the run's
 * own work, which can mention a limit or a login without being stopped by one.
 */
function errorEvents(stdout: string): string {
  const errors: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (!trimmed.startsWith("{")) {
      errors.push(trimmed);
      continue;
    }
    // A line cut short, e.g. by a kill, is no error event.
    const event = parseLine(trimmed);
    const error = errorOf(event) ?? errorOf(asRecord(event?.event));
    if (error !== undefined) errors.push(error);
  }
  return outputTail(errors.join("\n"));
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
      // In stream-json, stdout is the whole run, which can mention anything: read only the
      // error. With nothing on stderr and no error event, Claude was killed or crashed.
      error: classifyFailure(outputTail(result.stderr) || errorEvents(result.stdout)),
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
    return { ok: false, installed: true, reason: "claude auth status did not answer in time" };
  }
  try {
    const status: unknown = JSON.parse(result.stdout);
    if (typeof status === "object" && status !== null && "loggedIn" in status) {
      return status.loggedIn === true
        ? { ok: true }
        : {
            ok: false,
            installed: true,
            reason: "Claude Code is not logged in; run `claude` and log in",
          };
    }
  } catch {
    // Fall back to the exit code below.
  }
  return result.exitCode === 0
    ? { ok: true }
    : {
        ok: false,
        installed: true,
        reason: "Claude Code is not logged in; run `claude` and log in",
      };
}
