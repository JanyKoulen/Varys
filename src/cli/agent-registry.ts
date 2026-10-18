/** An agent session that connected to Varys's MCP server, e.g. Claude Code in a project. */
export interface AgentInfo {
  id: string;
  /** Spoken name, e.g. "Claude in Varys". */
  name: string;
}

interface Entry extends AgentInfo {
  inbox: string[];
  /** Resolves a waiting poll with the inbox. */
  wake: (() => void) | undefined;
  seenAt: number;
  spokeAt: number | undefined;
}

export interface AgentRegistry {
  /**
   * Waits for messages for this agent, at most `waitMs`. Polling keeps the agent listed: one
   * that hasn't polled for a while is dropped.
   */
  poll(agent: AgentInfo, waitMs: number, signal?: AbortSignal): Promise<string[]>;
  /** The agent said or asked something out loud, so it is the one "the same agent" means. */
  spoke(agent: AgentInfo): void;
  /**
   * Queues a message for an agent: the one named in `to` (matched loosely against the name),
   * else the one that spoke to the user last. Undefined when no agent fits.
   */
  tell(text: string, to?: string): AgentInfo | undefined;
  list(): AgentInfo[];
}

export function createAgentRegistry(
  options: { now?: () => number; staleMs?: number } = {},
): AgentRegistry {
  const now = options.now ?? Date.now;
  const staleMs = options.staleMs ?? 90_000;
  const agents = new Map<string, Entry>();

  const prune = () => {
    for (const [id, entry] of agents) {
      if (entry.wake === undefined && now() - entry.seenAt > staleMs) agents.delete(id);
    }
  };

  const words = (text: string) =>
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);

  const find = (to: string | undefined): Entry | undefined => {
    prune();
    const all = [...agents.values()];
    const latest = (list: Entry[]) =>
      list.sort((a, b) => (b.spokeAt ?? 0) - (a.spokeAt ?? 0) || b.seenAt - a.seenAt)[0];
    if (to !== undefined && to.trim() !== "") {
      const wanted = words(to).filter(
        (word) => !["the", "same", "agent", "in", "one"].includes(word),
      );
      const matches = all.filter((entry) => {
        const name = words(entry.name);
        return wanted.length > 0 && wanted.every((word) => name.includes(word));
      });
      if (matches.length > 0) return latest(matches);
    }
    return latest(all.filter((entry) => entry.spokeAt !== undefined)) ?? latest(all);
  };

  return {
    poll(agent, waitMs, signal) {
      let entry = agents.get(agent.id);
      if (entry === undefined) {
        entry = { ...agent, inbox: [], wake: undefined, seenAt: now(), spokeAt: undefined };
        agents.set(agent.id, entry);
      }
      entry.name = agent.name;
      entry.seenAt = now();
      const current = entry;
      const take = () => {
        current.wake = undefined;
        current.seenAt = now();
        return current.inbox.splice(0);
      };
      if (current.inbox.length > 0) return Promise.resolve(take());
      // Only one poll waits per agent; an older one is answered empty.
      current.wake?.();
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          resolve(take());
        };
        const timer = setTimeout(done, waitMs);
        signal?.addEventListener("abort", done, { once: true });
        current.wake = done;
      });
    },
    spoke(agent) {
      const entry = agents.get(agent.id) ?? {
        ...agent,
        inbox: [],
        wake: undefined,
        seenAt: now(),
        spokeAt: undefined,
      };
      entry.spokeAt = now();
      agents.set(agent.id, entry);
    },
    tell(text, to) {
      const entry = find(to);
      if (entry === undefined) return undefined;
      entry.inbox.push(text);
      entry.wake?.();
      return { id: entry.id, name: entry.name };
    },
    list() {
      prune();
      return [...agents.values()].map(({ id, name }) => ({ id, name }));
    },
  };
}
