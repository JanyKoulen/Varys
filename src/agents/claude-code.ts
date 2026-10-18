import { relative, sep } from "node:path";
import type {
  Agent,
  AgentAvailability,
  AgentReply,
  AgentRequest,
  ToolGrant,
} from "../core/providers.js";
import { agentEnvironment } from "./environment.js";
import { checkEditPath, checkImage, checkName, checkShellPrefix } from "./grants.js";
import { type CommandResult, runCommand } from "./process.js";
import {
  clampSpoken,
  classifyFailure,
  outputTail,
  parseStructuredReply,
  replyInstructions,
  replyJsonSchema,
} from "./reply.js";

export interface ClaudeCodeOptions {
  /** The agent's working folder. */
  cwd: string;
  command?: string;
  /** Arguments placed before Varys's own, e.g. a script path when `command` is node. */
  commandArgs?: string[];
  model?: string;
  maxBudgetUsd?: number;
  env?: NodeJS.ProcessEnv;
  killGraceMs?: number;
}

const chromeServer = "mcp__claude-in-chrome";
// Listed by name because a server-wide rule alone did not cover it in headless runs.
const chromeSensitiveTools = ["javascript_tool"];

export type ClaudeArgs = { ok: true; args: string[] } | { ok: false; reason: string };

interface Permissions {
  builtIn: Set<string>;
  allowed: string[];
  chrome: boolean;
}

function translateGrant(grant: ToolGrant, permissions: Permissions): string | undefined {
  const { builtIn, allowed } = permissions;
  switch (grant.kind) {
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
  options: Pick<ClaudeCodeOptions, "cwd" | "model" | "maxBudgetUsd">,
): ClaudeArgs {
  const permissions: Permissions = { builtIn: new Set(), allowed: [], chrome: false };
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

  const args = [
    "-p",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(replyJsonSchema),
    "--append-system-prompt",
    replyInstructions,
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    // Only the built-in tools the grants need exist at all; MCP tools still need an allow rule.
    "--tools",
    [...permissions.builtIn].sort().join(","),
  ];
  if (!request.persist) {
    args.push("--no-session-persistence");
  }
  if (request.resumeSessionId !== undefined) {
    args.push("--resume", request.resumeSessionId);
  }
  if (request.maxTurns !== undefined) {
    args.push("--max-turns", String(request.maxTurns));
  }
  if (options.maxBudgetUsd !== undefined) {
    args.push("--max-budget-usd", String(options.maxBudgetUsd));
  }
  if (options.model !== undefined) {
    args.push("--model", options.model);
  }
  if (permissions.chrome) {
    args.push("--chrome");
  }
  const allowed = [...new Set(permissions.allowed)];
  if (allowed.length > 0) {
    args.push("--allowedTools", ...allowed);
  }
  return { ok: true, args };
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
  subtype?: unknown;
  is_error?: unknown;
  result?: unknown;
  structured_output?: unknown;
  session_id?: unknown;
  total_cost_usd?: unknown;
  permission_denials?: unknown;
}

function findResult(stdout: string): ClaudeResult | undefined {
  const lines = stdout.trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    if (!line.startsWith("{")) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null) {
        return parsed as ClaudeResult;
      }
    } catch {
      // Not the result line; keep looking.
    }
  }
  return undefined;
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
      error: classifyFailure(output),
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
      const result = await runCommand(command, [...prefix, ...built.args], {
        ...commandOptions,
        env: agentEnvironment(baseEnv, request.runId, {
          // Without this, `claude -p` can wait up to 10 minutes for background work after a turn.
          CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "5000",
        }),
        input: claudeCodePrompt(request),
        timeoutMs: request.timeoutMs,
        ...(signal === undefined ? {} : { signal }),
      });
      return claudeCodeReply(result);
    },
  };
}
