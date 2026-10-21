import { basename } from "node:path";

/** An agent session that connected to Varys's MCP server, e.g. Claude Code in a project. */
export interface AgentInfo {
  id: string;
  /** Spoken name, e.g. "Claude in Varys". */
  name: string;
}

/** What the session is doing, from its hooks: working, done, or waiting on the user. */
export type AgentState = "working" | "done" | "waiting";

export interface AgentStatus extends AgentInfo {
  role?: string;
  folder?: string;
  state?: AgentState;
  /** One line on what it's doing or said last. */
  note?: string;
  /** Whether messages from the user reach it (a Claude Code session with the varys channel). */
  canReceive: boolean;
}

export interface CheckIn {
  agent: AgentInfo;
  folder?: string;
  /** The Claude Code or Codex process, to match its hooks to this session. */
  harnessPid?: number;
  canReceive: boolean;
  /** A name the session picked for itself. */
  name?: string;
  role?: string;
}

/** Finds the session a hook came from. */
export interface HookOrigin {
  sessionId?: string;
  harnessPid?: number;
  folder?: string;
}

export interface StatusUpdate extends HookOrigin {
  state: AgentState;
  note?: string;
  /** The user's request, which names a session that hasn't been named yet. */
  task?: string;
  /** Which agent's hook sent it, so its session can be reopened. */
  harness?: "claude-code" | "codex";
}

interface Entry extends AgentStatus {
  harnessPid: number | undefined;
  sessionId: string | undefined;
  /** Named by itself or the user, so its first task doesn't rename it. */
  named: boolean;
  inbox: string[];
  /** Resolves a waiting poll with the inbox. */
  wake: (() => void) | undefined;
  seenAt: number;
  spokeAt: number | undefined;
}

export interface AgentRegistry {
  /** Lists the session, or keeps it listed. Resolves with its current name. */
  checkIn(checkIn: CheckIn): AgentInfo;
  /** The session ended. Undefined `id` finds it from a hook's origin instead. */
  checkOut(id: string | undefined, origin?: HookOrigin): void;
  /** A hook reported what a session is doing. Undefined when no session fits. */
  update(update: StatusUpdate): AgentInfo | undefined;
  /**
   * Waits for messages for this agent, at most `waitMs`. Polling keeps the agent listed: one
   * that hasn't polled or checked in for a while is dropped.
   */
  poll(agent: AgentInfo, waitMs: number, signal?: AbortSignal): Promise<string[]>;
  /** The agent said or asked something out loud, so it is the one "the same agent" means. */
  spoke(agent: AgentInfo): void;
  /**
   * Queues a message for an agent: the one named in `to` (matched loosely against the name),
   * else the one that spoke to the user last. Undefined when no agent fits; `delivered` is
   * false when the one named can't take messages.
   */
  tell(text: string, to?: string): (AgentInfo & { delivered: boolean }) | undefined;
  /** The user renamed a session. Resolves with its old name, or undefined if none fits. */
  rename(who: string, name: string): string | undefined;
  /** The session the user means by `who`, e.g. "the tester", matched loosely by name or role. */
  find(who: string): AgentStatus | undefined;
  list(): AgentStatus[];
}

const maxName = 80;
const filler = new Set([
  "please",
  "can",
  "could",
  "would",
  "you",
  "hey",
  "ok",
  "okay",
  "so",
  "now",
]);

/** A few words of the user's first request, e.g. "fix the zap sound". */
export function taskWords(request: string): string {
  const words = request
    .replace(/```[\s\S]*?```/g, " ")
    // Context an app adds to the prompt, e.g. <system-reminder>…</system-reminder>.
    .replace(/<([a-z][\w-]*)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/[^\p{L}\p{N}'\s-]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  while (words.length > 0 && filler.has(words[0]?.toLowerCase() ?? "")) words.shift();
  const first = words.slice(0, 4).join(" ");
  return /^[A-Z][a-z]/.test(first) ? `${first[0]?.toLowerCase()}${first.slice(1)}` : first;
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

  const entryFor = (agent: AgentInfo, canReceive: boolean): Entry => {
    let entry = agents.get(agent.id);
    if (entry === undefined) {
      entry = {
        ...agent,
        canReceive,
        harnessPid: undefined,
        sessionId: undefined,
        named: false,
        inbox: [],
        wake: undefined,
        seenAt: now(),
        spokeAt: undefined,
      };
      agents.set(agent.id, entry);
    }
    entry.seenAt = now();
    return entry;
  };

  const words = (text: string) =>
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);

  const latest = (list: Entry[]) =>
    list.sort((a, b) => (b.spokeAt ?? 0) - (a.spokeAt ?? 0) || b.seenAt - a.seenAt)[0];

  const named = (to: string): Entry | undefined => {
    const wanted = words(to).filter(
      (word) => !["the", "same", "agent", "in", "one"].includes(word),
    );
    if (wanted.length === 0) return undefined;
    return latest(
      [...agents.values()].filter((entry) => {
        const name = [...words(entry.name), ...words(entry.role ?? "")];
        return wanted.every((word) => name.includes(word));
      }),
    );
  };

  const origin = ({ sessionId, harnessPid, folder }: HookOrigin): Entry | undefined => {
    prune();
    const all = [...agents.values()];
    if (sessionId !== undefined) {
      const bound = all.find((entry) => entry.sessionId === sessionId);
      if (bound !== undefined) return bound;
    }
    // Two sessions in one folder are told apart by their process, which keeps its MCP server
    // when the session id changes (e.g. after /clear).
    if (harnessPid !== undefined) {
      const same = all.find((entry) => entry.harnessPid === harnessPid);
      if (same !== undefined) return same;
    }
    return folder === undefined
      ? undefined
      : latest(
          all.filter(
            (entry) =>
              entry.sessionId === undefined &&
              entry.folder === folder &&
              (harnessPid === undefined || entry.harnessPid === undefined),
          ),
        );
  };

  const status = (entry: Entry): AgentStatus => ({
    id: entry.id,
    name: entry.name,
    canReceive: entry.canReceive,
    ...(entry.role === undefined ? {} : { role: entry.role }),
    ...(entry.folder === undefined ? {} : { folder: entry.folder }),
    ...(entry.state === undefined ? {} : { state: entry.state }),
    ...(entry.note === undefined ? {} : { note: entry.note }),
  });

  return {
    checkIn({ agent, folder, harnessPid, canReceive, name, role }) {
      const entry = entryFor(agent, canReceive);
      entry.canReceive = canReceive;
      if (folder !== undefined) entry.folder = folder;
      if (harnessPid !== undefined) entry.harnessPid = harnessPid;
      if (name !== undefined && name.trim() !== "") {
        entry.name = name.trim().slice(0, maxName);
        entry.named = true;
      }
      if (role !== undefined && role.trim() !== "") entry.role = role.trim();
      return { id: entry.id, name: entry.name };
    },
    checkOut(id, from = {}) {
      const entry = id === undefined ? origin(from) : agents.get(id);
      if (entry === undefined) return;
      entry.wake?.();
      agents.delete(entry.id);
    },
    update(update) {
      const entry = origin(update);
      if (entry === undefined) return undefined;
      if (update.sessionId !== undefined) entry.sessionId = update.sessionId;
      entry.state = update.state;
      if (update.note !== undefined) entry.note = update.note;
      if (update.task !== undefined && !entry.named) {
        const task = taskWords(update.task);
        if (task !== "") entry.name = `${entry.name}, ${task}`.slice(0, maxName);
        entry.named = true;
      }
      entry.seenAt = now();
      return { id: entry.id, name: entry.name };
    },
    poll(agent, waitMs, signal) {
      // Only a session that takes messages polls.
      const current = entryFor(agent, true);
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
      const entry = agents.get(agent.id) ?? entryFor(agent, true);
      entry.spokeAt = now();
    },
    tell(text, to) {
      prune();
      if (to !== undefined && to.trim() !== "") {
        const entry = named(to);
        if (entry !== undefined && !entry.canReceive) {
          return { id: entry.id, name: entry.name, delivered: false };
        }
      }
      const reachable = [...agents.values()].filter((entry) => entry.canReceive);
      const entry =
        (to === undefined ? undefined : named(to)) ??
        latest(reachable.filter((candidate) => candidate.spokeAt !== undefined)) ??
        latest(reachable);
      if (entry === undefined) return undefined;
      entry.inbox.push(text);
      entry.wake?.();
      return { id: entry.id, name: entry.name, delivered: true };
    },
    rename(who, name) {
      prune();
      const entry = named(who);
      if (entry === undefined || name.trim() === "") return undefined;
      const old = entry.name;
      entry.name = name.trim().slice(0, maxName);
      entry.named = true;
      return old;
    },
    find(who) {
      prune();
      const entry = named(who);
      return entry === undefined ? undefined : status(entry);
    },
    list() {
      prune();
      return [...agents.values()].map(status);
    },
  };
}

/** A folder the Claude desktop app made for a chat without a project, e.g. "scratch-2026-10-21-7946ef". */
const scratchFolder = /^scratch-\d{4}-\d{2}-\d{2}-[\da-f]+$/i;

/** "Claude in my-app", from the harness and the session's folder; just "Claude" for a scratch folder. */
export function agentName(harness: string | undefined, folder: string): string {
  const name = basename(folder);
  if (scratchFolder.test(name)) return harness ?? "Agent";
  return `${harness ?? "Agent"} in ${name || "this folder"}`.slice(0, maxName);
}
