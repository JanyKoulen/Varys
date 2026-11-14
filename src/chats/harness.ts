import { execFile } from "node:child_process";
import type { SessionAgent } from "../agents/kind.js";
import { builtInAgents } from "../agents/kinds.js";
import { errorCode } from "../core/unknown.js";

/** The agent process a hook or MCP server runs under, e.g. Claude Code's. */
export interface Harness {
  pid: number;
  /** Which agent it is, by its id. */
  agent: string;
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

/** Walks up from `pid` to the nearest process of one of the agents. */
export function findHarness(
  rows: Map<number, ProcessRow>,
  pid: number,
  kinds: readonly SessionAgent[] = builtInAgents,
): Harness | undefined {
  let current = pid;
  for (let depth = 0; depth < maxDepth && current > 1; depth += 1) {
    const row = rows.get(current);
    if (row === undefined) return undefined;
    const kind = kinds.find((each) => each.isProcess?.(row.command) === true);
    if (kind !== undefined) return { pid: current, agent: kind.id };
    current = row.ppid;
  }
  return undefined;
}

/** One `ps` call; undefined where there is no `ps` (Windows) or it fails. */
export function harnessOf(
  pid = process.ppid,
  kinds: readonly SessionAgent[] = builtInAgents,
): Promise<Harness | undefined> {
  if (process.platform === "win32") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-A", "-o", "pid=,ppid=,command="],
      { timeout: 2000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) =>
        resolve(error === null ? findHarness(parseProcessTable(stdout), pid, kinds) : undefined),
    );
  });
}

/**
 * Whether a process is still running, by its id. A process of another user counts: only "no
 * such process" says it is gone.
 */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}
