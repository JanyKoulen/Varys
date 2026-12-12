import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentRequest } from "../core/providers.js";
import { askFirstMatcher } from "./ask-first.js";
import { configArgs, type WantedCodexHook } from "./codex-hooks.js";
import { userToolsVariable } from "./environment.js";
import { checkEditPath, checkImage, checkName, checkShellPrefix } from "./grants.js";
import { replyInstructionsIn } from "./reply.js";

// How Varys starts Codex: its sandbox and approval policy, the command line and the prompt.
// codex.ts (one-off runs) and codex-session.ts (sessions) both start it this way.

export interface CodexOptions {
  /** The agent's working folder. */
  cwd: string;
  command?: string;
  /** Arguments placed before Varys's own, e.g. a script path when `command` is node. */
  commandArgs?: string[];
  model?: string;
  /**
   * The command that runs Varys's MCP server, e.g. `node main.js mcp`. Varys's runs get it in
   * place of the varys server the user registered, told which run it serves.
   */
  varysMcp?: readonly string[];
  env?: NodeJS.ProcessEnv;
  killGraceMs?: number;
  /** The language spoken answers are written in, by name; English when unset. */
  language?: string;
  /**
   * The command for the PreToolUse hook a run with the user's tools gets (`varys approve
   * --source codex`), which asks the user out loud before an ask-first step. Without it, such a
   * run is told to ask the user itself.
   */
  approveCommand?: string;
}

/**
 * The hooks a run gets: with the user's tools, the one that asks out loud before each step the
 * ask-first rules name, as a Claude Code run's permission check does. Varys's own tools never
 * need asking, and other runs keep to their grants.
 */
export function codexRunHooks(
  tools: AgentRequest["tools"],
  approveCommand: string | undefined,
): WantedCodexHook[] {
  if (approveCommand === undefined || !tools.some((grant) => grant.kind === "user")) return [];
  return [{ event: "PreToolUse", matcher: askFirstMatcher(), command: approveCommand }];
}

/**
 * For a run with the user's tools whose hook Codex wouldn't run, e.g. a Codex too old for hooks:
 * nothing asks the user out loud for it, so it asks them itself.
 */
export const codexAskYourselfNote = [
  "Varys can't ask the user out loud for you in this run. Before anything that sends a message",
  "or email, deletes, buys or pushes code, ask the user with the varys ask tool, and only go",
  "ahead if they clearly say yes.",
].join(" ");

export interface CodexFiles {
  schemaPath: string;
  outputPath: string;
}

export type CodexArgs = { ok: true; args: string[] } | { ok: false; reason: string };

/** What a run's grants come to in Codex's terms. */
export interface CodexPolicy {
  /** Unset leaves the sandbox to the user's own Codex config. */
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  /** Unset leaves web search to the user's own Codex config. */
  webSearch?: "live" | "disabled";
  /**
   * Who answers a command's request to run outside the sandbox. `never`: nobody, it is refused.
   * `auto-review`: Codex's own reviewer judges each one, as Claude Code's auto mode does.
   */
  approval: "never" | "auto-review";
  /** Config overrides, as `-c` takes them: dotted keys and TOML-like values. */
  config: Record<string, unknown>;
}

/** Codex's settings for an approval mode: its approval policy, and who reviews requests. */
export function codexApproval(approval: CodexPolicy["approval"]): {
  policy: "never" | "on-request";
  reviewer?: "auto_review";
} {
  return approval === "never"
    ? { policy: "never" }
    : { policy: "on-request", reviewer: "auto_review" };
}

/**
 * For runs with commands to run, said with the prompt: they may leave the sandbox. Codex's
 * sandbox may keep commands from the network, and keeps them from other apps, and its errors
 * read as if the site were down or the app weren't there.
 */
export const codexSandboxNote = [
  "Your commands run in a sandbox. A command that needs the network, such as an API call, may",
  "fail in it as if it couldn't connect, and one that controls another app, such as AppleScript",
  'or `open`, with errors like "Can\'t get application" even when the app is installed: run it',
  "again asking to leave the sandbox. If that is refused, tell the user the sandbox blocked it,",
  "never that the site is down or the app is missing. The clipboard can't be reached from the",
  "sandbox either: put text on it with a copy step of the varys screen tool.",
].join(" ");

// A server's table header in Codex's config.toml, `[mcp_servers.name]` or a table under it,
// with the name bare or quoted.
const serverTable = /^\s*\[\s*mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([\w-]+))\s*[\].]/;

/** The MCP servers a Codex config.toml names, by their table headers. */
export function codexServersIn(text: string): Set<string> {
  const names = new Set<string>();
  for (const line of text.split("\n")) {
    const match = serverTable.exec(line);
    const name = match?.[1] ?? match?.[2] ?? match?.[3];
    if (name !== undefined) names.add(name);
  }
  return names;
}

/** The MCP servers the user registered with Codex (`codex mcp add`); none when unreadable. */
export function registeredCodexServers(env: NodeJS.ProcessEnv): Set<string> {
  const home = env.CODEX_HOME || join(homedir(), ".codex");
  try {
    return codexServersIn(readFileSync(join(home, "config.toml"), "utf8"));
  } catch {
    return new Set();
  }
}

/**
 * Turns grants into Codex settings. Codex has no per-tool allowlist: its sandbox is the
 * boundary. Every run may read files and run read-only commands; an edit grant switches the
 * whole working folder to writable. A user grant runs outside the sandbox, as a Claude Code run
 * with the user's tools does, and leaves web search to the user's own Codex config. Grants it
 * can't express (the browser) are refused rather than widened. `registered` names the MCP
 * servers the user's Codex config has.
 */
export function codexPolicy(
  tools: AgentRequest["tools"],
  varysMcp: readonly string[] = [],
  registered: ReadonlySet<string> = new Set(),
): { ok: true; policy: CodexPolicy } | { ok: false; reason: string } {
  let sandbox: CodexPolicy["sandbox"];
  let web = false;
  let user = false;
  let commands = false;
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
      case "shell": {
        // Codex can't limit a run to one command, so the command is a guide (`codexInstructions`)
        // and the run may step outside its sandbox when Codex's reviewer agrees, e.g. to reach
        // the network the command needs.
        const problem = checkShellPrefix(grant.prefix);
        if (problem !== undefined) return { ok: false, reason: problem };
        commands = true;
        break;
      }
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
        // Runs never stop to ask, so Codex refuses a granted tool that would need asking. Only
        // for a server the user has: Codex refuses a whole config naming one without a command.
        if (registered.has(grant.server)) {
          config[`mcp_servers.${grant.server}.default_tools_approval_mode`] = "approve";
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

  const [mcpCommand, ...mcpArgs] = varysMcp;
  if (mcpCommand !== undefined) {
    // Codex starts MCP servers with only a few of its variables, so Varys's server would take
    // the run for a session of the user's, with all their grants. The whole table, since Codex
    // refuses a server without its command when the user registered none.
    config["mcp_servers.varys.command"] = mcpCommand;
    config["mcp_servers.varys.args"] = mcpArgs;
    config["mcp_servers.varys.env_vars"] = ["VARYS_RUN", userToolsVariable];
    // Runs never stop to ask, so Codex refuses any tool call that would need asking: every
    // Varys tool but the read-only ones. Varys's server offers a run only the tools it may use.
    config["mcp_servers.varys.default_tools_approval_mode"] = "approve";
  }

  // A run with the user's tools acts as a Claude Code run in auto mode does: outside the
  // sandbox, where a command can reach the network, the clipboard and other apps, with the
  // ask-first hook (`codexRunHooks`) asking the user out loud before sends, deletes, pushes and
  // purchases. A run with commands to run may step outside the sandbox when Codex's reviewer
  // agrees; any other run keeps to its grants.
  const policy: CodexPolicy = { approval: user || commands ? "auto-review" : "never", config };
  policy.sandbox = user ? "danger-full-access" : (sandbox ?? "read-only");
  if (web || !user) policy.webSearch = web ? "live" : "disabled";
  return { ok: true, policy };
}

/** Claude Code's names for its models, such as the starter routines' `model: haiku`. */
const claudeModel = /^(claude-|haiku|sonnet|opus)/i;

/**
 * The model a Codex run asks for: the routine's, else the one in config.json. A name only Claude
 * Code knows is passed over, so a routine written for Claude Code runs on Codex's own default
 * instead of failing.
 */
export function codexModel(
  wanted: string | undefined,
  configured: string | undefined,
): string | undefined {
  return [wanted, configured].find((model) => model !== undefined && !claudeModel.test(model));
}

/**
 * Builds the `codex exec` arguments, from the grants as `codexPolicy` reads them. `hooks` are
 * config entries for the run's own hooks and their trust.
 */
export function codexArgs(
  request: AgentRequest,
  options: Pick<CodexOptions, "cwd" | "model" | "varysMcp">,
  files: CodexFiles,
  registered: ReadonlySet<string> = new Set(),
  hooks: Record<string, unknown> = {},
): CodexArgs {
  const read = codexPolicy(request.tools, options.varysMcp, registered);
  if (!read.ok) return read;
  const { policy } = read;
  const approval = codexApproval(policy.approval);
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
    `approval_policy="${approval.policy}"`,
    ...(approval.reviewer === undefined ? [] : ["-c", `approvals_reviewer="${approval.reviewer}"`]),
    ...(policy.webSearch === undefined ? [] : ["-c", `web_search="${policy.webSearch}"`]),
    ...mcpConfig,
    ...configArgs(hooks),
  ];
  if (!request.persist) {
    shared.push("--ephemeral");
  }
  const model = codexModel(request.model, options.model);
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

export function codexPrompt(request: AgentRequest, language?: string, askAloud = false): string {
  return `${request.prompt}\n\n${codexInstructions(request.tools, language, askAloud)}`;
}

/** For a run granted commands, which Codex can't hold it to: they guide it. */
function commandsNote(commands: readonly string[]): string {
  return `This run is meant to do its work with these commands: ${commands.join(", ")}. Use others only when the job needs them.`;
}

/**
 * What every Codex run is told besides its prompt, in `language`. `askAloud`: Varys asks the user
 * out loud before the run's ask-first steps, through its hook.
 */
export function codexInstructions(
  tools: AgentRequest["tools"],
  language?: string,
  askAloud = false,
): string {
  const user = tools.some((grant) => grant.kind === "user");
  const commands = tools.flatMap((grant) =>
    grant.kind === "shell" ? [`\`${grant.prefix.join(" ")}\``] : [],
  );
  if (!user) {
    return commands.length === 0
      ? replyInstructionsIn(language)
      : [replyInstructionsIn(language), commandsNote(commands), codexSandboxNote].join("\n\n");
  }
  const notes = [replyInstructionsIn(language)];
  if (!askAloud) notes.push(codexAskYourselfNote);
  return notes.join("\n\n");
}
