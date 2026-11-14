import type { AgentRequest } from "../core/providers.js";
import { checkEditPath, checkImage, checkName } from "./grants.js";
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
