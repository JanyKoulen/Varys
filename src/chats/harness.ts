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

/** The processes running now, by one `ps` call; undefined without `ps` (Windows) or on failure. */
export function processTable(signal?: AbortSignal): Promise<Map<number, ProcessRow> | undefined> {
  if (process.platform === "win32") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-A", "-o", "pid=,ppid=,command="],
      { timeout: 2000, maxBuffer: 8 * 1024 * 1024, signal },
      (error, stdout) => resolve(error === null ? parseProcessTable(stdout) : undefined),
    );
  });
}

/** Whether `pid` runs under `ancestor`, a few parents up at most. */
export function runsUnder(
  rows: ReadonlyMap<number, { ppid: number }>,
  pid: number,
  ancestor: number,
): boolean {
  let current = pid;
  for (let depth = 0; depth < maxDepth && current > 1; depth += 1) {
    const parent = rows.get(current)?.ppid;
    if (parent === undefined) return false;
    if (parent === ancestor) return true;
    current = parent;
  }
  return false;
}

/** Walks up from `pid` to the nearest process of one of the agents. */
export function findHarness(
  rows: ReadonlyMap<number, ProcessRow>,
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

/** The agent process `pid` runs under, from one `ps` call; undefined where it can't tell. */
export async function harnessOf(
  pid = process.ppid,
  kinds: readonly SessionAgent[] = builtInAgents,
): Promise<Harness | undefined> {
  const rows = await processTable();
  return rows === undefined ? undefined : findHarness(rows, pid, kinds);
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
