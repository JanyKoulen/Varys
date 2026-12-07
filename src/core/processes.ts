import { runProgram } from "./run.js";
import { errorCode } from "./unknown.js";

// The processes running on this computer, read with one `ps` call, and which runs under which:
// how Varys tells the agent a hook runs under, its own runs among an agent's sessions, and the
// app a chat runs in.

/** One process in the table: its parent, and its command line as `ps` shows it. */
export interface ProcessRow {
  ppid: number;
  command: string;
}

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
export async function processTable(
  signal?: AbortSignal,
): Promise<Map<number, ProcessRow> | undefined> {
  if (process.platform === "win32") return undefined;
  const printed = await runProgram("ps", ["-A", "-o", "pid=,ppid=,command="], {
    timeout: 2000,
    maxBuffer: 8 * 1024 * 1024,
    signal,
  }).catch(() => undefined);
  return printed === undefined ? undefined : parseProcessTable(printed);
}

/**
 * `pid` and then its parents, nearest first: at most `limit` of them, ending before init (pid
 * 1) or at a process the table doesn't hold.
 */
export function* lineage(
  rows: ReadonlyMap<number, { ppid: number }>,
  pid: number,
  limit: number,
): Generator<number> {
  let current: number | undefined = pid;
  for (let depth = 0; depth < limit && current !== undefined && current > 1; depth += 1) {
    yield current;
    current = rows.get(current)?.ppid;
  }
}

/** Whether `pid` runs under `ancestor`, a few parents up at most. */
export function runsUnder(
  rows: ReadonlyMap<number, { ppid: number }>,
  pid: number,
  ancestor: number,
): boolean {
  for (const each of lineage(rows, pid, 8)) {
    if (rows.get(each)?.ppid === ancestor) return true;
  }
  return false;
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
