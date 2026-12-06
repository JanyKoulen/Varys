import { execFile } from "node:child_process";
import type { OpenSession, SessionAgent } from "../agents/kind.js";
import { parseProcessTable } from "./harness.js";

// Reads each agent's own list of its open sessions, e.g. `claude agents --json`, so Varys knows
// every session on the computer, also those whose hooks haven't reported. Varys's own runs are
// left out: they are its work, not the user's chats. An agent that can't list its sessions (not
// installed, too old) is asked again only after a while.

/** One agent's open sessions, and when the list was read. */
export interface AgentCensus {
  harness: string;
  sessions: OpenSession[];
  readAt: number;
}

export interface CensusOptions {
  agents: readonly SessionAgent[];
  /** Varys's own process: sessions running under it are its own runs. */
  ownPid?: number;
  /** The processes running now, by id, with their parents; undefined where it can't tell. */
  processes?: (signal?: AbortSignal) => Promise<Map<number, { ppid: number }> | undefined>;
  /** How long an agent that couldn't list its sessions is left alone. */
  retryMs?: number;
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

/** Reads every agent's list of open sessions; `signal` stops the reading. Never throws. */
export function createCensus(
  options: CensusOptions,
): (signal?: AbortSignal) => Promise<AgentCensus[]> {
  const now = options.now ?? Date.now;
  const retryMs = options.retryMs ?? 10 * 60_000;
  /** When each agent that couldn't list its sessions may be asked again. */
  const resting = new Map<string, number>();

  const listing = options.agents.filter((agent) => agent.openSessions !== undefined);

  return async (signal) => {
    const due = listing.filter((agent) => (resting.get(agent.id) ?? 0) <= now());
    if (due.length === 0) return [];
    const readAt = now();
    const [lists, rows] = await Promise.all([
      Promise.all(due.map((agent) => agent.openSessions?.(signal).catch(() => undefined))),
      options.ownPid === undefined ? undefined : options.processes?.(signal),
    ]);
    // Stopped: what was read is cut short, and says nothing of the agents.
    if (signal?.aborted === true) return [];
    const own = (session: OpenSession) =>
      rows !== undefined &&
      options.ownPid !== undefined &&
      session.pid !== undefined &&
      runsUnder(rows, session.pid, options.ownPid);
    const found: AgentCensus[] = [];
    due.forEach((agent, index) => {
      const sessions = lists[index];
      if (sessions === undefined) {
        resting.set(agent.id, now() + retryMs);
        return;
      }
      resting.delete(agent.id);
      found.push({
        harness: agent.id,
        sessions: sessions.filter((session) => !own(session)),
        readAt,
      });
    });
    return found;
  };
}
