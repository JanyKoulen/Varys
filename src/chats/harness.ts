import type { SessionAgent } from "../agents/kind.js";
import { builtInAgents } from "../agents/kinds.js";
import { lineage, type ProcessRow, processTable } from "../core/processes.js";

/** The agent process a hook or MCP server runs under, e.g. Claude Code's. */
export interface Harness {
  pid: number;
  /** Which agent it is, by its id. */
  agent: string;
}

const maxDepth = 8;

/** Walks up from `pid` to the nearest process of one of the agents. */
export function findHarness(
  rows: ReadonlyMap<number, ProcessRow>,
  pid: number,
  kinds: readonly SessionAgent[] = builtInAgents,
): Harness | undefined {
  for (const each of lineage(rows, pid, maxDepth)) {
    const row = rows.get(each);
    if (row === undefined) return undefined;
    const kind = kinds.find((agent) => agent.isProcess?.(row.command) === true);
    if (kind !== undefined) return { pid: each, agent: kind.id };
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
