import { relative, sep } from "node:path";
import { defined } from "../core/defined.js";
import type { AgentRequest, ToolGrant } from "../core/providers.js";
import { profileFileName } from "../memory/profile.js";
import { varysPluginId } from "./claude-plugin.js";
import { checkEditPath, checkImage, checkName, checkShellPrefix } from "./grants.js";
import { replyInstructionsIn, replyJsonSchema } from "./reply.js";

// How Varys starts Claude Code: the command line, the ask-first permission rules and hooks,
// the MCP config and the prompt. claude-code.ts (one-off runs), claude-session.ts (sessions)
// and claude-background.ts (background chats) all start it this way.

/**
 * The Varys tools a run of Varys's gets, every one allowed: they are how it talks to the user
 * and hands work on, so none needs asking. One left off waits for auto mode's check on every
 * call, a round trip that can also stop it.
 */
export const ownRunTools = [
  "say",
  "ask",
  "look",
  "now",
  "use",
  "watch",
  "when",
  "learn",
  "handoff",
  "tell",
  "open_chat",
];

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
  // Deleting. On Windows without Git, Claude Code runs commands in PowerShell, whose rules also
  // match a command's aliases: Remove-Item covers rm, del, rmdir and rd.
  "Bash(rm *)",
  "Bash(rmdir *)",
  "PowerShell(Remove-Item *)",
  "mcp__*__delete*",
  "mcp__*__trash*",
  "mcp__*__remove*",
  // Pushing
  "Bash(git push *)",
  "PowerShell(git push *)",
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
  approveCommand?: HookRun;
  /**
   * The command for Claude Code's PreToolUse hook (`varys allowed`), which lets a step auto mode
   * stopped run when the user then allowed it out loud.
   */
  allowedCommand?: HookRun;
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

/**
 * What a Claude Code hook runs: a line for its shell, or with `args` a program that Claude Code
 * starts itself, with no shell.
 */
export interface HookRun {
  command: string;
  args?: string[];
}

export interface AskFirstHooks {
  /** `varys approve`, for PermissionRequest and PermissionDenied. */
  approve: HookRun;
  /** `varys allowed`, for PreToolUse. */
  allowed?: HookRun;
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
  const command = (run: HookRun, timeout: number) => [
    { hooks: [{ type: "command", ...run, timeout }] },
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
function askFirstHooks(
  options: Pick<ClaudeCodeOptions, "approveCommand" | "allowedCommand">,
): AskFirstHooks | undefined {
  if (options.approveCommand === undefined) return undefined;
  return {
    approve: options.approveCommand,
    ...defined({ allowed: options.allowedCommand }),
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
      allowed.push(...ownRunTools.map((tool) => `mcp__varys__${tool}`));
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
      // A run may wait before it tries its command again, e.g. for a device that isn't ready.
      // Claude Code checks each part of `sleep 5 && …` on its own, so nothing else gets in.
      allowed.push(`Bash(${command})`, `Bash(${command} *)`, "Bash(sleep *)");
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
function varysMcpConfig(command: string, args: readonly string[]) {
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
