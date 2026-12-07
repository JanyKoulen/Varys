import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { AgentKind, OpenSession } from "../agents/kind.js";
import { agentShortLabel as shortLabelOf } from "../agents/kinds.js";

// Every agent session Varys knows of: the user's own chats, which check in through the hooks `varys
// setup` installs, and the sessions Varys started. For each it keeps a spoken name, the folder, and
// what it is doing now (working, waiting for the user, asking for approval, idle or ended), so
// Varys can answer "what are my agents doing?" and pass words to the right one.

/** An agent session Varys knows of, e.g. Claude Code in a project. */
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

/** Which agent a session runs, by its id, e.g. "claude-code". */
export type HarnessName = string;

/** What a session that needs the user needs them for: a permission, or an answer to a question. */
export type Needs = NonNullable<OpenSession["needs"]>;

/**
 * What a session waits on, in the few words shown and said for it: the one place they are
 * written. Undefined when it waits on nothing.
 */
export function waitNote(wait: {
  state?: AgentState;
  needs?: Needs;
  failed?: boolean;
}): string | undefined {
  if (wait.failed === true) return "Stopped because of an error.";
  if (wait.state !== "approval") return undefined;
  switch (wait.needs) {
    case "permission":
      return "Needs your permission.";
    case "answer":
      return "Has a question for you.";
    default:
      return "Needs you.";
  }
}

export interface AgentStatus extends AgentInfo {
  role?: string;
  folder?: string;
  state?: AgentState;
  /** One line on what it's doing or said last. */
  note?: string;
  /** While it needs the user: what for, when Varys knows. */
  needs?: Needs;
  /** While it is done: whether it stopped on an error. */
  failed?: boolean;
  sessionId?: string;
  harness?: HarnessName;
  /** Where the session takes messages, when its agent has an inbox, e.g. Claude Code's socket. */
  socket?: string;
  /** A name the session or the user picked, without the folder. */
  ownName?: string;
  /**
   * A few words on what it is for, to tell it apart by: the name Varys gave a chat it started,
   * e.g. "check the latest PR", else the start of its first request, e.g. "fix the zap sound".
   */
  topic?: string;
  /** Its title in the agent's own list of chats and in the Claude app, e.g. "Garden plans". */
  title?: string;
  /** When a hook last reported, in milliseconds since the epoch. */
  lastActive: number;
  /** When its current or last turn started, from the user's prompt. */
  workingSince?: number;
  /** The agent's process, e.g. Claude Code's, when its hooks or MCP server found it. */
  harnessPid?: number;
}

export interface CheckIn {
  agent: AgentInfo;
  folder?: string;
  /** The agent's process, to match its hooks to this session. */
  harnessPid?: number;
  /** Which agent it runs, by its id, when the MCP server found its process. */
  harness?: HarnessName;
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
  /** While it needs the user: what for. */
  needs?: Needs;
  /** It stopped on an error. */
  failed?: boolean;
  /** The user's request, which names a desktop app chat that has no folder of its own. */
  task?: string;
  /** Which agent's hook sent it, so its session can be reopened. */
  harness?: HarnessName;
  socket?: string;
  /** At the end of a turn: its last message, said when it answers the user. */
  reply?: string;
  /** Its title in the agent's own list of chats and in the Claude app. */
  title?: string;
  /** At the end of a turn: the agent can be handed its turn back once, with a note. */
  handsBack?: boolean;
  /** At the end of a turn that went on because a Stop hook handed it back. */
  handedBack?: boolean;
}

interface Entry extends Omit<AgentStatus, "harnessPid"> {
  harnessPid: number | undefined;
  /**
   * The name from the folder, e.g. "my-app", or the harness, e.g. "Claude", where the folder's
   * name says nothing about the session.
   */
  base: string;
  /**
   * In a folder whose name doesn't tell sessions apart (see `plainFolder`), so it is called by
   * its title, "your Garden plans chat", else after the place, "your Varys chat", where its topic
   * tells it apart.
   */
  plain: boolean;
  /** Checked in through Varys's MCP server, which keeps it listed with a heartbeat. */
  mcp: boolean;
  /**
   * Known from before Varys restarted, and not heard from since: when, so it ends if it doesn't
   * check in or report again, as a session that is still open does within a heartbeat.
   */
  restoredAt: number | undefined;
  seenAt: number;
  spokeAt: number | undefined;
  /**
   * Its agent's own list of open sessions showed it, so it ends once that list no longer does.
   */
  listed: boolean;
  /** When a hook last said what it does: a list read before then is older news. */
  reportedAt: number | undefined;
}

/** What an agent's list of open sessions changed. */
export interface CensusChanges {
  /** Sessions gone from the list, so ended. */
  ended: AgentStatus[];
  /** Sessions that have just started waiting on the user's answer to a question. */
  asking: AgentStatus[];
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
  restore(sessions: readonly AgentStatus[]): void;
  /**
   * The agent said or asked something out loud, or the user told it something, so it is the one
   * "the same agent" means.
   */
  spoke(agent: AgentInfo): void;
  /**
   * The open sessions the user may mean by `who`: the best matches by name or role, so two
   * sessions called "game" both come back. Without `who`, the one "it" means: the session that
   * spoke or was spoken to last, else the most recently active one that takes messages.
   */
  match(who?: string): AgentStatus[];
  /** The user renamed a session. Resolves with its old name, or undefined if none fits. */
  rename(who: string, name: string): string | undefined;
  /**
   * Varys started a chat and gave it a name in the agent's list of sessions, e.g. "check the
   * latest PR". The chat is known by its session id or the start of it (Claude Code's short id)
   * until its hooks report it; the name then tells it apart from others in its folder.
   */
  title(session: string, title: string): void;
  /** The session a hook came from, if it is listed. */
  whose(origin: HookOrigin): AgentInfo | undefined;
  /** The session the user means by `who`, e.g. "the tester", matched loosely by name or role. */
  find(who: string): AgentStatus | undefined;
  /** The session `who` names that has ended, the latest when several fit: it was open earlier. */
  ended(who: string): AgentStatus | undefined;
  get(id: string): AgentStatus | undefined;
  /** Sessions that are open now. */
  list(): AgentStatus[];
  /** Sessions active in the last `withinMs`, ended ones too, most recent first. */
  active(withinMs: number): AgentStatus[];
  /**
   * An agent's own list of its open sessions, e.g. `claude agents --json`: adds the ones no hook
   * has reported, says which are working or need the user, and ends the ones it listed before
   * that are gone from it. `readAt` is when the list was read: what a hook said since is newer.
   * Resolves with the sessions it ended, and the ones that have just asked the user a question.
   */
  census(harness: HarnessName, sessions: readonly OpenSession[], readAt?: number): CensusChanges;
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

/** Words that don't name a session, e.g. in "the same agent". */
const notNames = new Set(["the", "same", "agent", "session", "in", "one"]);

/**
 * What a session in a folder that doesn't tell sessions apart is called: by the title it has in
 * the user's list of chats, "your Garden plans chat", which tells it apart from the others there.
 * Without one, "your Varys chat" in a folder named after Varys, "your Claude chat" for a desktop
 * app chat with no project. Never the first words of its request, which can be anything: "the
 * user said could".
 */
function placeName(folder: string | undefined, harness: string, title?: string): string {
  // Without commas, which would read as the end of the name when it is said.
  const titled = title?.replace(/,/g, "").replace(/\s+/g, " ").trim();
  if (titled !== undefined && titled !== "") {
    return /\bchat$/i.test(titled) ? `your ${titled}` : `your ${titled} chat`;
  }
  const words = basename(folder ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  if (words.includes("varys")) return "your Varys chat";
  return `your ${harness === "Agent" ? "agent" : harness} chat`;
}

export function createAgentRegistry(
  options: {
    now?: () => number;
    staleMs?: number;
    keepMs?: number;
    /** The agents Varys knows, to name a session after its agent; the built-in ones by default. */
    kinds?: readonly AgentKind[];
    /**
     * How long a session from before a restart stays listed without checking in or reporting.
     * One that is still open checks in within a heartbeat (half a minute).
     */
    restoredMs?: number;
    /**
     * Whether the agent process a session runs in is still there, by its id. A session whose
     * process is gone has ended, though no hook said so: closed with its window, or killed.
     * Without it, a session ends only when it says so or its heartbeat stops.
     */
    alive?: (pid: number) => boolean;
  } = {},
): AgentRegistry {
  const now = options.now ?? Date.now;
  const staleMs = options.staleMs ?? 90_000;
  const keepMs = options.keepMs ?? dayMs;
  const restoredMs = options.restoredMs ?? 3 * 60_000;
  const agentShortLabel = (id: string | undefined) => shortLabelOf(id, options.kinds);
  const agents = new Map<string, Entry>();

  const open = (entry: Entry) => entry.state !== "ended";

  const nameFor = (entry: Entry): string => {
    const own = entry.ownName;
    if (own !== undefined) {
      const inFolder = entry.plain || own.toLowerCase().includes(entry.base.toLowerCase());
      return (inFolder ? own : `${own} in ${entry.base}`).slice(0, maxName);
    }
    return (entry.plain ? placeName(entry.folder, entry.base, entry.title) : entry.base).slice(
      0,
      maxName,
    );
  };

  /** Names Varys gave chats it started, by session id or its start, until their hooks report. */
  const titles = new Map<string, { title: string; at: number }>();
  /** The name Varys gave the chat, once its hooks report the session id it started with. */
  const titled = (entry: Entry) => {
    const id = entry.sessionId;
    if (id === undefined) return;
    for (const [session, { title }] of titles) {
      if (!id.startsWith(session)) continue;
      entry.topic = title;
      titles.delete(session);
    }
  };

  const end = (entry: Entry) => {
    entry.state = "ended";
  };

  const prune = () => {
    for (const [id, entry] of agents) {
      // A session checked in through the MCP server ends when its heartbeat stops.
      if (entry.mcp && open(entry) && now() - entry.seenAt > staleMs) {
        end(entry);
      }
      // One from before a restart that hasn't been heard from since has closed meanwhile.
      if (entry.restoredAt !== undefined && open(entry) && now() - entry.restoredAt > restoredMs) {
        end(entry);
      }
      // Its process is gone: closed without a word, e.g. with its window. One that checks in
      // through the MCP server goes by its heartbeat instead.
      const pid = entry.harnessPid;
      if (!entry.mcp && pid !== undefined && open(entry) && options.alive?.(pid) === false) {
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
      plain: false,
      mcp: false,
      restoredAt: undefined,
      harnessPid: undefined,
      seenAt: at,
      lastActive: at,
      spokeAt: undefined,
      listed: false,
      reportedAt: undefined,
    };
    agents.set(id, entry);
    return entry;
  };

  const entryFor = (agent: AgentInfo): Entry => {
    const entry = agents.get(agent.id) ?? create(agent.id, agent.name, now());
    entry.mcp = true;
    entry.seenAt = now();
    entry.restoredAt = undefined;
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

  /**
   * The words a session answers to when `wanted` are said: its name and role, and its title in
   * the user's list of chats ("garden plans"). A chat called after its place answers to its topic
   * ("the zap sound"), and to "your Varys chat" said whole: "Varys" alone is Varys.
   */
  const callWords = (entry: Entry, wanted: readonly string[]): string[] => {
    const role = words(entry.role ?? "");
    const title = words(entry.title ?? "").filter((word) => word !== "varys");
    if (!entry.plain || entry.ownName !== undefined) {
      return [...words(entry.name), ...title, ...role];
    }
    const topic = words(entry.topic ?? "");
    return wanted.includes("chat")
      ? ["your", "my", ...words(entry.name), ...title, ...topic, ...role]
      : [...title, ...topic, ...role];
  };

  /**
   * Open sessions whose name or role has every word of `to`; an exact name wins. With `ended`,
   * the sessions that ended instead.
   */
  const matching = (to: string, ended = false): Entry[] => {
    const wanted = words(to).filter((word) => !notNames.has(word));
    if (wanted.length === 0) return [];
    const found = [...agents.values()].filter((entry) => {
      const name = callWords(entry, wanted);
      return open(entry) !== ended && wanted.every((word) => name.includes(word));
    });
    const exact = found.filter((entry) => words(entry.name).join(" ") === wanted.join(" "));
    return exact.length > 0 ? exact : found;
  };

  /** One session for `to`; the latest to speak when several fit. */
  const named = (to: string): Entry | undefined => latest(matching(to));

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
    lastActive: entry.lastActive,
    role: entry.role,
    folder: entry.folder,
    state: entry.state,
    note: entry.note,
    needs: entry.needs,
    failed: entry.failed,
    sessionId: entry.sessionId,
    harness: entry.harness,
    socket: entry.socket,
    ownName: entry.ownName,
    topic: entry.topic,
    title: entry.title,
    workingSince: entry.workingSince,
    harnessPid: entry.harnessPid,
  });

  const placeIn = (entry: Entry, folder: string, harness: string | undefined) => {
    entry.folder = folder;
    entry.plain = plainFolder(folder);
    entry.base = agentName(harness, folder);
  };

  /**
   * The session an agent's list shows: by its session id, else by its process, whose session id
   * changed (e.g. after /clear), else a new one.
   */
  const listedEntry = (harness: HarnessName, session: OpenSession): Entry => {
    const all = [...agents.values()];
    const known =
      all.find((entry) => entry.sessionId === session.sessionId) ??
      (session.pid === undefined
        ? undefined
        : all.find((entry) => open(entry) && entry.harnessPid === session.pid));
    if (known !== undefined) {
      known.sessionId = session.sessionId;
      if (known.harness === undefined) known.harness = harness;
      return known;
    }
    const label = agentShortLabel(harness);
    const id = session.sessionId.slice(0, 64);
    const entry = create(agents.has(id) ? randomUUID() : id, label ?? "Agent", now());
    entry.sessionId = session.sessionId;
    entry.harness = harness;
    if (session.folder !== undefined) placeIn(entry, session.folder, label);
    titled(entry);
    return entry;
  };

  return {
    checkIn({ agent, folder, harnessPid, harness, name, role }) {
      prune();
      let entry = agents.get(agent.id);
      if (entry === undefined) {
        // Hooks may have reported the session before its MCP server checked in. Not a session
        // from before a restart: a new one in its folder would take over its name and inbox.
        const found = nearby(
          { folder, harnessPid },
          (candidate) => !candidate.mcp && candidate.restoredAt === undefined,
        );
        if (found !== undefined) {
          agents.delete(found.id);
          found.id = agent.id;
          agents.set(agent.id, found);
        }
      }
      entry = entryFor(agent);
      if (harness !== undefined && entry.harness === undefined) entry.harness = harness;
      if (folder !== undefined) {
        // A session's MCP server from before an update still names it after a folder like ~/Varys.
        const label = agentShortLabel(entry.harness);
        entry.base = plainFolder(agent.name) ? agentName(label, folder) : agent.name;
        entry.folder = folder;
        entry.plain = plainFolder(folder);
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
      // A list read before this is older news, and mustn't bring the session back.
      entry.reportedAt = now();
      return status(entry);
    },
    update(update) {
      let entry = origin(update);
      if (entry === undefined) {
        if (update.sessionId === undefined && update.folder === undefined) return undefined;
        const label = agentShortLabel(update.harness);
        // A session that went on under a new id after /clear keeps its old one, which a resume
        // of that old chat elsewhere mustn't take over.
        const id = update.sessionId?.slice(0, 64);
        entry = create(
          id === undefined || agents.has(id) ? randomUUID() : id,
          label ?? "Agent",
          now(),
        );
      }
      const label = agentShortLabel(update.harness);
      if (update.folder !== undefined && entry.folder === undefined) {
        placeIn(entry, update.folder, label);
      }
      if (update.sessionId !== undefined) entry.sessionId = update.sessionId;
      // Named by Varys as it started it: that name comes before the first words of its request.
      titled(entry);
      // Not a process that was already gone, which would end the session at once.
      if (update.harnessPid !== undefined && options.alive?.(update.harnessPid) !== false) {
        entry.harnessPid = update.harnessPid;
      }
      if (update.harness !== undefined) entry.harness = update.harness;
      if (update.socket !== undefined) entry.socket = update.socket;
      if (update.title !== undefined && update.title.trim() !== "") {
        entry.title = update.title.replace(/\s+/g, " ").trim().slice(0, maxName);
      }
      if (update.state === "working" && entry.state !== "working") entry.workingSince = now();
      entry.state = update.state;
      entry.needs = update.state === "approval" ? update.needs : undefined;
      entry.failed = update.failed === true ? true : undefined;
      const waits = update.needs !== undefined || update.failed === true;
      const note = update.note ?? (waits ? waitNote(entry) : undefined);
      if (note !== undefined) entry.note = note;
      if (update.task !== undefined && entry.topic === undefined) {
        const task = taskWords(update.task);
        if (task !== "") entry.topic = task;
      }
      entry.name = nameFor(entry);
      entry.lastActive = now();
      entry.seenAt = now();
      entry.reportedAt = now();
      entry.restoredAt = undefined;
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
        const label = agentShortLabel(session.harness);
        const entry = create(session.id, session.name, session.lastActive);
        entry.restoredAt = now();
        if (session.folder !== undefined) placeIn(entry, session.folder, label);
        if (session.topic !== undefined) entry.topic = session.topic;
        if (session.title !== undefined) entry.title = session.title;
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
    spoke(agent) {
      const entry = agents.get(agent.id) ?? entryFor(agent);
      entry.spokeAt = now();
    },
    match(who) {
      prune();
      if (who !== undefined && who.trim() !== "") return matching(who).map(status);
      const reachable = [...agents.values()].filter(
        (entry) => open(entry) && entry.socket !== undefined,
      );
      const entry =
        latest([...agents.values()].filter((e) => open(e) && e.spokeAt !== undefined)) ??
        latest(reachable);
      return entry === undefined ? [] : [status(entry)];
    },
    title(session, title) {
      const name = title.replace(/\s+/g, " ").trim().slice(0, maxName);
      if (session.trim() === "" || name === "") return;
      for (const [known, { at }] of titles) {
        if (now() - at > keepMs) titles.delete(known);
      }
      titles.set(session.trim(), { title: name, at: now() });
      // Its hooks may have reported it already.
      for (const entry of agents.values()) titled(entry);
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
    ended(who) {
      prune();
      const entry = matching(who, true).sort((a, b) => b.lastActive - a.lastActive)[0];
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
    census(harness, sessions, readAt = now()) {
      prune();
      const shown = new Set<Entry>();
      const asking: AgentStatus[] = [];
      for (const session of sessions) {
        const entry = listedEntry(harness, session);
        shown.add(entry);
        entry.listed = true;
        entry.seenAt = now();
        entry.restoredAt = undefined;
        if (session.pid !== undefined && options.alive?.(session.pid) !== false) {
          entry.harnessPid = session.pid;
        }
        if (session.name !== undefined && entry.title === undefined) {
          entry.title = session.name.replace(/\s+/g, " ").trim().slice(0, maxName);
        }
        entry.name = nameFor(entry);
        const newer = entry.reportedAt === undefined || entry.reportedAt < readAt;
        if (newer && listedStateWins(entry, session)) {
          if (session.state === "working" && entry.state !== "working") entry.workingSince = now();
          // A question the list shows that Varys knew nothing of: no hook says it out loud.
          const asks = session.needs === "answer" && entry.needs !== "answer";
          entry.state = session.state;
          entry.needs = session.needs;
          entry.failed = session.failed;
          entry.note = waitNote(session);
          entry.lastActive = now();
          if (asks) asking.push(status(entry));
        }
      }
      const ended: AgentStatus[] = [];
      for (const entry of agents.values()) {
        if (entry.harness !== harness || !entry.listed || !open(entry) || shown.has(entry))
          continue;
        // A hook spoke for it after the list was read.
        if (entry.reportedAt !== undefined && entry.reportedAt >= readAt) continue;
        end(entry);
        entry.lastActive = now();
        ended.push(status(entry));
      }
      return { ended, asking };
    },
  };
}

/**
 * Whether what an agent's own list says a session does replaces what Varys knew. The list says
 * whether it works or needs the user right now; whether a session at rest is done or idle, and
 * what it said, the hooks tell better.
 */
function listedStateWins(known: AgentStatus, listed: OpenSession): boolean {
  if (known.state === undefined || known.state === "ended") return true;
  // Still needing the user, now for something else, e.g. a question after a permission.
  if (known.state === "approval" && listed.state === "approval") {
    return listed.needs !== undefined && listed.needs !== known.needs;
  }
  if (listed.state === "working" || listed.state === "approval")
    return known.state !== listed.state;
  return known.state === "working" || known.state === "approval";
}

/** A folder the Claude desktop app made for a chat without a project, e.g. "scratch-2026-10-21-7946ef". */
const scratchFolder = /^scratch-\d{4}-\d{2}-\d{2}-[\da-f]+$/i;

function isScratch(folder: string): boolean {
  return scratchFolder.test(basename(folder));
}

/**
 * A folder whose name doesn't tell the user which session it is: a desktop app scratch folder,
 * or one named after Varys itself, e.g. ~/Varys or ~/.varys. "Varys is idle" would sound like
 * Varys talking about itself, and three sessions there would all be "Varys".
 */
function plainFolder(folder: string): boolean {
  const name = basename(folder);
  const words = name.toLowerCase().split(/[^a-z0-9]+/);
  return name === "" || isScratch(folder) || words.includes("varys");
}

/**
 * "my-app", from the session's folder; the harness ("Claude") for a folder whose name says
 * nothing about it, where the session is called after its place instead ("your Claude chat").
 */
export function agentName(harness: string | undefined, folder: string): string {
  if (plainFolder(folder)) return harness ?? "Agent";
  return basename(folder).slice(0, maxName);
}
