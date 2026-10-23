import { randomUUID } from "node:crypto";
import { basename } from "node:path";

/** A Claude Code or Codex session Varys knows of, e.g. Claude Code in a project. */
export interface AgentInfo {
  id: string;
  /** Spoken name, e.g. "my-app", or "tester in my-app" once it has a name of its own. */
  name: string;
}

/**
 * What the session is doing, from its hooks: working, waiting for the user's reply, asking
 * for approval, idle (waiting a while, or not asked anything yet) or ended.
 */
export type AgentState = "working" | "waiting" | "approval" | "idle" | "ended";

export type HarnessName = "claude-code" | "codex";

export interface AgentStatus extends AgentInfo {
  role?: string;
  folder?: string;
  state?: AgentState;
  /** One line on what it's doing or said last. */
  note?: string;
  sessionId?: string;
  harness?: HarnessName;
  /** Claude Code's messaging socket for the session, to deliver messages to it. */
  socket?: string;
  /** A name the session or the user picked, without the folder. */
  ownName?: string;
  /** When a hook last reported, in milliseconds since the epoch. */
  lastActive: number;
  /**
   * Whether messages from the user reach it (a Claude Code session with the varys channel).
   * @deprecated Delivery moves to Claude Code's own messaging; this goes with the channel.
   */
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
  state: Exclude<AgentState, "ended">;
  /** The hook event, e.g. "Stop". */
  event?: string;
  note?: string;
  /** The user's request, which names a desktop app chat that has no folder of its own. */
  task?: string;
  /** Which agent's hook sent it, so its session can be reopened. */
  harness?: HarnessName;
  socket?: string;
}

interface Entry extends AgentStatus {
  harnessPid: number | undefined;
  /** The name from the folder, e.g. "my-app", or "Claude" for a desktop app scratch chat. */
  base: string;
  /** In a desktop app scratch folder, where the first request tells chats apart. */
  scratch: boolean;
  /** A few words of the first request, for a scratch chat. */
  topic: string | undefined;
  /** Checked in through Varys's MCP server, which keeps it listed with a heartbeat. */
  mcp: boolean;
  inbox: string[];
  /** Resolves a waiting poll with the inbox. */
  wake: (() => void) | undefined;
  seenAt: number;
  spokeAt: number | undefined;
}

export interface AgentRegistry {
  /** Lists the session, or keeps it listed. Resolves with its current name. */
  checkIn(checkIn: CheckIn): AgentInfo;
  /**
   * The session ended. Undefined `id` finds it from a hook's origin instead. Resolves with the
   * ended session, which stays in `active` until it is a day old.
   */
  checkOut(id: string | undefined, origin?: HookOrigin): AgentStatus | undefined;
  /**
   * A hook reported what a session is doing; a session Varys hasn't seen yet is added. Undefined
   * when the report says too little to tell which session it is.
   */
  update(update: StatusUpdate): AgentStatus | undefined;
  /** Sessions known before Varys restarted, e.g. from the shelf. Known ones are left alone. */
  restore(sessions: readonly Omit<AgentStatus, "canReceive">[]): void;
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
  /** The session a hook came from, if it is listed. */
  whose(origin: HookOrigin): AgentInfo | undefined;
  /** The session the user means by `who`, e.g. "the tester", matched loosely by name or role. */
  find(who: string): AgentStatus | undefined;
  get(id: string): AgentStatus | undefined;
  /** Sessions that are open now. */
  list(): AgentStatus[];
  /** Sessions active in the last `withinMs`, ended ones too, most recent first. */
  active(withinMs: number): AgentStatus[];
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

const dayMs = 24 * 3_600_000;
const harnessLabels: Record<HarnessName, string> = { "claude-code": "Claude", codex: "Codex" };

export function createAgentRegistry(
  options: { now?: () => number; staleMs?: number; keepMs?: number } = {},
): AgentRegistry {
  const now = options.now ?? Date.now;
  const staleMs = options.staleMs ?? 90_000;
  const keepMs = options.keepMs ?? dayMs;
  const agents = new Map<string, Entry>();

  const open = (entry: Entry) => entry.state !== "ended";

  const nameFor = (entry: Entry): string => {
    const own = entry.ownName;
    if (own !== undefined) {
      const inFolder = entry.scratch || own.toLowerCase().includes(entry.base.toLowerCase());
      return (inFolder ? own : `${own} in ${entry.base}`).slice(0, maxName);
    }
    return (entry.topic === undefined ? entry.base : `${entry.base}, ${entry.topic}`).slice(
      0,
      maxName,
    );
  };

  const end = (entry: Entry) => {
    entry.state = "ended";
    entry.wake?.();
  };

  const prune = () => {
    for (const [id, entry] of agents) {
      // A session checked in through the MCP server ends when its heartbeat stops.
      if (entry.mcp && open(entry) && entry.wake === undefined && now() - entry.seenAt > staleMs) {
        end(entry);
      }
      if (now() - entry.lastActive > keepMs) agents.delete(id);
    }
  };

  const create = (id: string, base: string, at: number): Entry => {
    const entry: Entry = {
      id,
      name: base,
      base,
      scratch: false,
      topic: undefined,
      canReceive: false,
      mcp: false,
      harnessPid: undefined,
      inbox: [],
      wake: undefined,
      seenAt: at,
      lastActive: at,
      spokeAt: undefined,
    };
    agents.set(id, entry);
    return entry;
  };

  const entryFor = (agent: AgentInfo, canReceive: boolean): Entry => {
    let entry = agents.get(agent.id);
    if (entry === undefined) {
      entry = create(agent.id, agent.name, now());
      entry.canReceive = canReceive;
    }
    entry.mcp = true;
    entry.seenAt = now();
    if (!open(entry)) entry.state = "idle";
    return entry;
  };

  const words = (text: string) =>
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);

  const latest = (list: Entry[]) =>
    list.sort(
      (a, b) =>
        (b.spokeAt ?? 0) - (a.spokeAt ?? 0) || b.lastActive - a.lastActive || b.seenAt - a.seenAt,
    )[0];

  const named = (to: string): Entry | undefined => {
    const wanted = words(to).filter(
      (word) => !["the", "same", "agent", "in", "one"].includes(word),
    );
    if (wanted.length === 0) return undefined;
    return latest(
      [...agents.values()].filter((entry) => {
        const name = [...words(entry.name), ...words(entry.role ?? "")];
        return open(entry) && wanted.every((word) => name.includes(word));
      }),
    );
  };

  /** An open session that `harnessPid` or `folder` points to, among those `fits` allows. */
  const nearby = (
    { harnessPid, folder }: HookOrigin,
    fits: (entry: Entry) => boolean,
  ): Entry | undefined => {
    const all = [...agents.values()].filter((entry) => open(entry) && fits(entry));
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
              entry.folder === folder &&
              (harnessPid === undefined || entry.harnessPid === undefined),
          ),
        );
  };

  const origin = (from: HookOrigin): Entry | undefined => {
    prune();
    if (from.sessionId !== undefined) {
      const bound = [...agents.values()].find((entry) => entry.sessionId === from.sessionId);
      if (bound !== undefined) return bound;
    }
    // Only a session with no hook reports yet, or one whose id changed in the same process.
    return nearby(
      from,
      (entry) =>
        entry.sessionId === undefined ||
        (from.harnessPid !== undefined && entry.harnessPid === from.harnessPid),
    );
  };

  const status = (entry: Entry): AgentStatus => ({
    id: entry.id,
    name: entry.name,
    canReceive: entry.canReceive,
    lastActive: entry.lastActive,
    ...(entry.role === undefined ? {} : { role: entry.role }),
    ...(entry.folder === undefined ? {} : { folder: entry.folder }),
    ...(entry.state === undefined ? {} : { state: entry.state }),
    ...(entry.note === undefined ? {} : { note: entry.note }),
    ...(entry.sessionId === undefined ? {} : { sessionId: entry.sessionId }),
    ...(entry.harness === undefined ? {} : { harness: entry.harness }),
    ...(entry.socket === undefined ? {} : { socket: entry.socket }),
    ...(entry.ownName === undefined ? {} : { ownName: entry.ownName }),
  });

  const placeIn = (entry: Entry, folder: string, harness: string | undefined) => {
    entry.folder = folder;
    entry.scratch = isScratch(folder);
    if (!entry.scratch) entry.base = agentName(harness, folder);
  };

  return {
    checkIn({ agent, folder, harnessPid, canReceive, name, role }) {
      prune();
      let entry = agents.get(agent.id);
      if (entry === undefined) {
        // Hooks may have reported the session before its MCP server checked in.
        const found = nearby({ folder, harnessPid }, (candidate) => !candidate.mcp);
        if (found !== undefined) {
          agents.delete(found.id);
          found.id = agent.id;
          agents.set(agent.id, found);
        }
      }
      entry = entryFor(agent, canReceive);
      entry.canReceive = canReceive;
      if (folder !== undefined) {
        entry.base = agent.name;
        entry.folder = folder;
        entry.scratch = isScratch(folder);
      }
      if (harnessPid !== undefined) entry.harnessPid = harnessPid;
      if (name !== undefined && name.trim() !== "") entry.ownName = name.trim().slice(0, maxName);
      if (role !== undefined && role.trim() !== "") entry.role = role.trim();
      entry.name = nameFor(entry);
      return { id: entry.id, name: entry.name };
    },
    checkOut(id, from = {}) {
      const entry = id === undefined ? origin(from) : agents.get(id);
      if (entry === undefined) return undefined;
      end(entry);
      entry.lastActive = now();
      return status(entry);
    },
    update(update) {
      let entry = origin(update);
      if (entry === undefined) {
        if (update.sessionId === undefined && update.folder === undefined) return undefined;
        const label = update.harness === undefined ? undefined : harnessLabels[update.harness];
        entry = create(update.sessionId?.slice(0, 64) ?? randomUUID(), label ?? "Agent", now());
      }
      const label = update.harness === undefined ? undefined : harnessLabels[update.harness];
      if (update.folder !== undefined && entry.folder === undefined) {
        placeIn(entry, update.folder, label);
      }
      if (update.sessionId !== undefined) entry.sessionId = update.sessionId;
      if (update.harnessPid !== undefined) entry.harnessPid = update.harnessPid;
      if (update.harness !== undefined) entry.harness = update.harness;
      if (update.socket !== undefined) entry.socket = update.socket;
      entry.state = update.state;
      if (update.note !== undefined) entry.note = update.note;
      if (update.task !== undefined && entry.scratch && entry.topic === undefined) {
        const task = taskWords(update.task);
        if (task !== "") entry.topic = task;
      }
      entry.name = nameFor(entry);
      entry.lastActive = now();
      entry.seenAt = now();
      return status(entry);
    },
    restore(sessions) {
      for (const session of sessions) {
        const known = [...agents.values()].some(
          (entry) =>
            entry.id === session.id ||
            (session.sessionId !== undefined && entry.sessionId === session.sessionId),
        );
        if (known || now() - session.lastActive > keepMs) continue;
        const label = session.harness === undefined ? undefined : harnessLabels[session.harness];
        const entry = create(session.id, session.name, session.lastActive);
        if (session.folder !== undefined) placeIn(entry, session.folder, label);
        // A scratch chat's name already holds its first request.
        if (entry.scratch) entry.base = session.name;
        if (session.ownName !== undefined) entry.ownName = session.ownName;
        if (session.sessionId !== undefined) entry.sessionId = session.sessionId;
        if (session.harness !== undefined) entry.harness = session.harness;
        if (session.socket !== undefined) entry.socket = session.socket;
        if (session.role !== undefined) entry.role = session.role;
        if (session.note !== undefined) entry.note = session.note;
        if (session.state !== undefined) entry.state = session.state;
        entry.name = nameFor(entry);
      }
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
      const reachable = [...agents.values()].filter((entry) => open(entry) && entry.canReceive);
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
      entry.ownName = name.trim().slice(0, maxName);
      entry.name = nameFor(entry);
      return old;
    },
    whose(from) {
      const entry = origin(from);
      return entry === undefined ? undefined : { id: entry.id, name: entry.name };
    },
    find(who) {
      prune();
      const entry = named(who);
      return entry === undefined ? undefined : status(entry);
    },
    get(id) {
      const entry = agents.get(id);
      return entry === undefined ? undefined : status(entry);
    },
    list() {
      prune();
      return [...agents.values()].filter(open).map(status);
    },
    active(withinMs) {
      prune();
      return [...agents.values()]
        .filter((entry) => now() - entry.lastActive <= withinMs)
        .sort((a, b) => b.lastActive - a.lastActive)
        .map(status);
    },
  };
}

/** A folder the Claude desktop app made for a chat without a project, e.g. "scratch-2026-10-21-7946ef". */
const scratchFolder = /^scratch-\d{4}-\d{2}-\d{2}-[\da-f]+$/i;

function isScratch(folder: string): boolean {
  return scratchFolder.test(basename(folder));
}

/** "my-app", from the session's folder; the harness ("Claude") for a scratch folder. */
export function agentName(harness: string | undefined, folder: string): string {
  const name = basename(folder);
  if (name === "" || isScratch(folder)) return harness ?? "Agent";
  return name.slice(0, maxName);
}
