import { readFile } from "node:fs/promises";
import { maxObserveSeconds } from "../control/control-protocol.js";
import { writePrivateFile } from "../core/files.js";

// Codex gives up on an MCP tool call after a minute unless the server's table in its
// config.toml says otherwise (`tool_timeout_sec`), and `codex mcp add` has no flag for it.
// Varys's `watch` runs up to ten minutes and `ask` may wait its turn to speak first, so setup
// gives Varys's server longer, and tells the server how long with `--tool-timeout`.

/**
 * How long setup gives an agent for one of Varys's tool calls: long enough for the longest
 * watch, with time to spare for its answer.
 */
export const toolTimeoutSeconds = maxObserveSeconds + 60;

const varysTable = /^\s*\[\s*mcp_servers\s*\.\s*(?:varys|"varys")\s*\]\s*(?:#.*)?$/;
const anyTable = /^\s*\[/;
const timeoutKey = /^\s*tool_timeout_sec\s*=/;

/**
 * Codex's config.toml with `tool_timeout_sec` set in Varys's server table, keeping every other
 * line as it was; undefined when there is no such table, e.g. when `codex mcp add` failed.
 */
export function withToolTimeout(text: string, seconds: number): string | undefined {
  const lines = text.split("\n");
  const header = lines.findIndex((line) => varysTable.test(line));
  if (header === -1) return undefined;
  const next = lines.findIndex((line, index) => index > header && anyTable.test(line));
  const end = next === -1 ? lines.length : next;
  const setting = `tool_timeout_sec = ${seconds}`;
  const existing = lines.findIndex(
    (line, index) => index > header && index < end && timeoutKey.test(line),
  );
  if (existing !== -1) {
    lines[existing] = setting;
  } else {
    // After the table's last setting, so a blank line before the next table stays.
    let last = end - 1;
    while (last > header && (lines[last] ?? "").trim() === "") last -= 1;
    lines.splice(last + 1, 0, setting);
  }
  return lines.join("\n");
}

/** Gives Varys's MCP server in Codex's config.toml `seconds` per tool call. Resolves with whether it could. */
export async function setCodexToolTimeout(path: string, seconds: number): Promise<boolean> {
  const text = await readFile(path, "utf8").catch(() => "");
  const next = withToolTimeout(text, seconds);
  if (next === undefined) return false;
  if (next !== text) await writePrivateFile(path, next);
  return true;
}
