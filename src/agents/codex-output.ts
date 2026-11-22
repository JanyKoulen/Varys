import { defined } from "../core/defined.js";
import type { AgentAvailability, AgentReply, TokenUsage } from "../core/providers.js";
import { recordOrEmpty } from "../core/unknown.js";
import type { CommandResult } from "./process.js";
import { classifyFailure, finalReply, outputTail } from "./reply.js";
import { summarizeToolInput } from "./tool-summary.js";

// Reading what Codex prints: its JSON events as they come (tool calls, token use) and its
// final message, as Varys's AgentReply.

interface CodexEvents {
  threadId?: string;
  failure?: string;
  usage?: TokenUsage;
}

/** A token count as Codex reports it; 0 for anything that isn't one. */
export function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

const codexNonTools = new Set(["agent_message", "reasoning", "error", "user_message", "todo_list"]);

/**
 * An MCP call's tool, named the way Claude names it, `mcp__<server>__<tool>`, in `codex exec`
 * runs and sessions alike: Varys tells its own tools and a task's connectors apart by it.
 */
export function codexMcpToolName(item: Record<string, unknown>): string {
  const server = typeof item.server === "string" ? item.server : "mcp";
  const tool = typeof item.tool === "string" ? item.tool : "tool";
  return `mcp__${server}__${tool}`;
}

/** The item an `item.started` line of Codex's `--json` output starts, if it is a tool call. */
function startedTool(line: string): Record<string, unknown> | undefined {
  if (!line.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  const event = recordOrEmpty(parsed);
  if (event.type !== "item.started") return undefined;
  const item = recordOrEmpty(event.item);
  return typeof item.type === "string" && !codexNonTools.has(item.type) ? item : undefined;
}

/** A tool call's name, named the way Claude's are where Codex's differ. */
function itemToolName(item: Record<string, unknown>): string {
  if (item.type === "mcp_tool_call") return codexMcpToolName(item);
  if (item.type === "command_execution") return "shell";
  return String(item.type);
}

/** The tool call one Codex `--json` line starts, with a short summary of its input. */
export function codexToolCall(line: string): { name: string; input?: string } | undefined {
  const item = startedTool(line);
  if (item === undefined) return undefined;
  const input = summarizeToolInput(item.command ?? item.arguments ?? item.query);
  return { name: itemToolName(item), ...defined({ input }) };
}

/** The tool name in one Codex `--json` line, if that line starts a tool call. */
export function codexToolName(line: string): string | undefined {
  const item = startedTool(line);
  return item === undefined ? undefined : itemToolName(item);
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
      const usage = recordOrEmpty(event.usage);
      const cached = tokenCount(usage.cached_input_tokens);
      const sofar = events.usage ?? { inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
      events.usage = {
        inputTokens: sofar.inputTokens + Math.max(0, tokenCount(usage.input_tokens) - cached),
        cachedTokens: sofar.cachedTokens + cached,
        outputTokens: sofar.outputTokens + tokenCount(usage.output_tokens),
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
    // Its stdout is the run's events, which can mention anything; the error is in stderr.
    reply.error = classifyFailure(events.failure ?? outputTail(result.stderr));
    reply.detail = `codex exited with ${result.exitCode ?? result.signal}: ${outputTail(output)}`;
    return reply;
  }

  return { ...reply, ...finalReply(lastMessage) };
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
    return { ok: false, installed: true, reason: "codex login status did not answer in time" };
  }
  return result.exitCode === 0
    ? { ok: true }
    : { ok: false, installed: true, reason: "Codex is not logged in; run `codex login`" };
}
