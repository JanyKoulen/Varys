import { execFile } from "node:child_process";
import { basename } from "node:path";

/** The Claude Code or Codex process a hook or MCP server runs under. */
export interface Harness {
  pid: number;
  /** Started with the varys channel, so the user's messages reach it. */
  channel: boolean;
}

interface ProcessRow {
  ppid: number;
  command: string;
}

const maxDepth = 8;

/** Parses `ps -A -o pid=,ppid=,command=`. */
export function parseProcessTable(text: string): Map<number, ProcessRow> {
  const rows = new Map<number, ProcessRow>();
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match !== null) {
      rows.set(Number(match[1]), { ppid: Number(match[2]), command: match[3] ?? "" });
    }
  }
  return rows;
}

/** `claude …`, `node …/claude-code/cli.js …` or `codex …`, by the program or the script it runs. */
function isHarness(command: string): boolean {
  return command
    .split(/\s+/)
    .slice(0, 2)
    .some(
      (part) =>
        /^(claude|codex)([-.][\w.-]*)?$/i.test(basename(part)) ||
        /[\\/]@(anthropic-ai[\\/]claude-code|openai[\\/]codex)[\\/]/.test(part),
    );
}

/** `claude --dangerously-load-development-channels server:varys`, maybe with other channels. */
export function loadsVarysChannel(command: string): boolean {
  return /\s--\S*channels\b/.test(command) && /\bserver:varys\b/.test(command);
}

/** Walks up from `pid` to the nearest Claude Code or Codex process. */
export function findHarness(rows: Map<number, ProcessRow>, pid: number): Harness | undefined {
  let current = pid;
  for (let depth = 0; depth < maxDepth && current > 1; depth += 1) {
    const row = rows.get(current);
    if (row === undefined) return undefined;
    if (isHarness(row.command)) return { pid: current, channel: loadsVarysChannel(row.command) };
    current = row.ppid;
  }
  return undefined;
}

/** One `ps` call; undefined where there is no `ps` (Windows) or it fails. */
export function harnessOf(pid = process.ppid): Promise<Harness | undefined> {
  if (process.platform === "win32") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-A", "-o", "pid=,ppid=,command="],
      { timeout: 2000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) =>
        resolve(error === null ? findHarness(parseProcessTable(stdout), pid) : undefined),
    );
  });
}
