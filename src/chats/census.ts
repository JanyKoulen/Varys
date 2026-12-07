import { execFile } from "node:child_process";
import type { OpenSession, SessionAgent } from "../agents/kind.js";
import { parseProcessTable } from "./harness.js";

// Reads each agent's own list of its open sessions, e.g. `claude agents --json`, so Varys knows
// every session on the computer, also those whose hooks haven't reported. Varys's own runs are
// left out: they are its work, not the user's chats.
//
// Reading a list costs something (`claude agents` starts a Node program), so an agent is read at
// every poll only while it has sessions open; otherwise now and then, to find one no hook has
// reported. One that can't list its sessions (not installed, too old) is asked again later and
// later, doubling each time, as any exponential backoff does.

/** One agent's open sessions, and when the list was read. */
export interface SessionList {
  harness: string;
  sessions: OpenSession[];
  readAt: number;
}

/**
 * Reads the lists that are due; `signal` stops the reading. `open` says whether Varys knows an
 * open session of an agent, by its id, so its list is read at every poll. Never throws.
 */
export type ReadSessionLists = (
  signal?: AbortSignal,
  open?: (harness: string) => boolean,
) => Promise<SessionList[]>;

export interface CensusOptions {
  agents: readonly SessionAgent[];
  /** Varys's own process: sessions running under it are its own runs. */
  ownPid?: number;
  /** The processes running now, by id, with their parents; undefined where it can't tell. */
  processes?: (signal?: AbortSignal) => Promise<Map<number, { ppid: number }> | undefined>;
  /** How often an agent with no session open is read, to find one its hooks haven't reported. */
  quietMs?: number;
  /** The longest an agent that couldn't list its sessions is left alone. */
  maxRestMs?: number;
  now?: () => number;
}

const maxDepth = 8;

/** Whether `pid` runs under `ancestor`, a few parents up at most. */
export function runsUnder(
  rows: Map<number, { ppid: number }>,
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

/** The processes running now, from one `ps` call; undefined where there is no `ps` (Windows). */
export function processTable(
  signal?: AbortSignal,
): Promise<Map<number, { ppid: number }> | undefined> {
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

/** How one agent's list was read last. */
interface LastRead {
  at: number;
  /** Whether it showed any session. */
  listed: boolean;
  /** How many times in a row it couldn't be read. */
  failures: number;
}

/** Makes the reader of every agent's list of open sessions. */
export function createCensus(options: CensusOptions): ReadSessionLists {
  const now = options.now ?? Date.now;
  const quietMs = options.quietMs ?? 5 * 60_000;
  const maxRestMs = options.maxRestMs ?? 3_600_000;
  const last = new Map<string, LastRead>();

  const listing = options.agents.filter((agent) => agent.openSessions !== undefined);

  /** Whether an agent's list is read now: always once, then by how it went last time. */
  const due = (agent: SessionAgent, at: number, open: (harness: string) => boolean) => {
    const read = last.get(agent.id);
    if (read === undefined) return true;
    if (read.failures > 0) {
      return at - read.at >= Math.min(quietMs * 2 ** (read.failures - 1), maxRestMs);
    }
    return read.listed || open(agent.id) || at - read.at >= quietMs;
  };

  return async (signal, open = () => false) => {
    const readAt = now();
    const reading = listing.filter((agent) => due(agent, readAt, open));
    if (reading.length === 0) return [];
    const [lists, rows] = await Promise.all([
      Promise.all(reading.map((agent) => agent.openSessions?.(signal).catch(() => undefined))),
      options.ownPid === undefined ? undefined : options.processes?.(signal),
    ]);
    // Stopped: what was read is cut short, and says nothing of the agents.
    if (signal?.aborted === true) return [];
    const own = (session: OpenSession) =>
      rows !== undefined &&
      options.ownPid !== undefined &&
      session.pid !== undefined &&
      runsUnder(rows, session.pid, options.ownPid);
    const found: SessionList[] = [];
    reading.forEach((agent, index) => {
      const sessions = lists[index];
      if (sessions === undefined) {
        const failures = (last.get(agent.id)?.failures ?? 0) + 1;
        last.set(agent.id, { at: readAt, listed: false, failures });
        return;
      }
      const users = sessions.filter((session) => !own(session));
      last.set(agent.id, { at: readAt, listed: users.length > 0, failures: 0 });
      found.push({ harness: agent.id, sessions: users, readAt });
    });
    return found;
  };
}
