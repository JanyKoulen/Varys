import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { defined } from "../core/defined.js";
import { writePrivateFile } from "../core/files.js";
import type { VarysPaths } from "../core/paths.js";
import { errorMessage } from "../core/unknown.js";

// The shelf: what happened with sessions and tasks over the last day, kept per place in
// `~/.varys/places/<place>/shelf.json`. It lets Varys answer "what are my agents doing?" with what
// finished or started recently, and list the user's agent sessions again after a restart.

/** The place everything belongs to until places can be set up. */
const defaultPlace = "home";

/** Shelf ids of tasks Varys started, as against runs of routines. */
export const taskIdPrefix = "task-";

/** `~/.varys/places/<place>/shelf.json`. */
export function shelfFile(paths: Pick<VarysPaths, "home">, place = defaultPlace): string {
  return join(paths.home, "places", place, "shelf.json");
}

/** Which agent a session runs, by its id, e.g. "claude-code". */
const harness = z.string().min(1).max(64).exactOptional();

const sessionSchema = z.object({
  id: z.string(),
  name: z.string(),
  sessionId: z.string().exactOptional(),
  folder: z.string().exactOptional(),
  harness,
  socket: z.string().exactOptional(),
  ownName: z.string().exactOptional(),
  topic: z.string().exactOptional(),
  title: z.string().exactOptional(),
  role: z.string().exactOptional(),
  state: z.enum(["working", "waiting", "approval", "idle", "ended"]).exactOptional(),
  note: z.string().exactOptional(),
  lastActive: z.number(),
});

/** A session as the shelf keeps it, enough to list it again after Varys restarts. */
export type ShelfSession = z.infer<typeof sessionSchema>;

/** "approval" while the task waits for the user to allow something. */
export type TaskState = "working" | "approval" | "done" | "failed";

/** The agent session a task ran in, so it can be reopened. */
export interface TaskSession {
  sessionId?: string;
  /** Which agent it runs, by its id. */
  harness?: string;
  /** The session is the user's own chat, which Varys added to, not one it started. */
  userChat?: boolean;
}

const entrySchema = z.object({
  /** A session the user has, a task Varys started, or something the user asked. */
  kind: z.enum(["session", "task", "asked"]),
  id: z.string(),
  /** When it started, in milliseconds since the epoch. */
  since: z.number(),
  /** When it last changed. It drops off the shelf a day after that. */
  at: z.number(),
  /** The session's name, the task's name, or the user's words. */
  title: z.string(),
  state: z.string().exactOptional(),
  folder: z.string().exactOptional(),
  /** One line on what it's doing or said last. */
  note: z.string().exactOptional(),
  session: sessionSchema.exactOptional(),
  /** The agent session a task ran in. */
  sessionId: z.string().exactOptional(),
  harness,
  /** The task's session is the user's own chat, which Varys added to. */
  userChat: z.boolean().exactOptional(),
});

export type ShelfEntry = z.infer<typeof entrySchema>;

const fileSchema = z.object({ entries: z.array(entrySchema) });

/**
 * What is running in a place and what happened there in the last day: the user's sessions,
 * tasks Varys started and what the user asked. Varys writes it from what it sees, with no
 * model call, and agents can read the file.
 */
export interface Shelf {
  /**
   * Reads the file, so a restart keeps the day so far. A missing or broken file starts empty.
   * What was recorded before it, e.g. a session that checked in while Varys started, is kept.
   */
  load(): Promise<void>;
  session(session: ShelfSession): void;
  /** `folder` is where the task runs, e.g. a project's folder; `session` is its agent session. */
  task(
    id: string,
    title: string,
    state: TaskState,
    note?: string,
    folder?: string,
    session?: TaskSession,
  ): void;
  asked(text: string): void;
  /** Everything from the last day, oldest first. */
  entries(): ShelfEntry[];
  /** The sessions on the shelf, to list them again after a restart. */
  sessions(): ShelfSession[];
  /** Writes what is waiting now; resolves once the file reflects everything recorded so far. */
  flush(): Promise<void>;
}

export interface ShelfOptions {
  file: string;
  now?: () => number;
  keepMs?: number;
  limit?: number;
}

const maxText = 300;
const writeDelayMs = 1000;

function short(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > maxText ? `${flat.slice(0, maxText - 1)}…` : flat;
}

export function createShelf(options: ShelfOptions): Shelf {
  const now = options.now ?? Date.now;
  const keepMs = options.keepMs ?? 24 * 3_600_000;
  const limit = options.limit ?? 300;
  let entries: ShelfEntry[] = [];
  let asked = 0;
  let writing: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  let loading: Promise<void> | undefined;

  const prune = () => {
    const cutoff = now() - keepMs;
    entries = entries.filter((entry) => entry.at >= cutoff).sort((a, b) => a.at - b.at);
    entries.splice(0, Math.max(0, entries.length - limit));
  };

  /** Adds the file's entries to the shelf; an entry recorded before the read wins over its copy. */
  const read = async () => {
    let stored: ShelfEntry[] = [];
    try {
      const parsed = fileSchema.safeParse(JSON.parse(await readFile(options.file, "utf8")));
      if (parsed.success) stored = parsed.data.entries;
    } catch {
      // Nothing on the shelf yet.
    }
    const recorded = new Set(entries.map((entry) => `${entry.kind}:${entry.id}`));
    entries = [...stored.filter((entry) => !recorded.has(`${entry.kind}:${entry.id}`)), ...entries];
    prune();
  };
  /** The file is read once, before anything is written over it. */
  const load = () => {
    loading ??= read();
    return loading;
  };

  const write = () => {
    timer = undefined;
    const file = options.file;
    writing = writing
      .then(async () => {
        // A hook can come before Varys loads the shelf: the day so far isn't written over.
        await load();
        await mkdir(dirname(file), { recursive: true });
        await writePrivateFile(file, `${JSON.stringify({ entries }, null, 2)}\n`);
      })
      .catch((error: unknown) => {
        const message = errorMessage(error);
        console.error(`could not write the shelf: ${message}`);
      });
  };

  /** Changes come in bursts, e.g. a hook per prompt; write once they settle. */
  const persist = () => {
    if (timer !== undefined) return;
    timer = setTimeout(write, writeDelayMs);
    timer.unref?.();
  };

  const put = (entry: Omit<ShelfEntry, "since">) => {
    const index = entries.findIndex((old) => old.kind === entry.kind && old.id === entry.id);
    const since = index === -1 ? entry.at : (entries[index]?.since ?? entry.at);
    if (index !== -1) entries.splice(index, 1);
    entries.push({ ...entry, since });
    prune();
    persist();
  };

  return {
    load,

    session(session) {
      put({
        kind: "session",
        // Hooks know a session by its id; the registry's id can change when its MCP server checks in.
        id: session.sessionId ?? session.id,
        at: session.lastActive,
        title: session.name,
        ...defined({ state: session.state, folder: session.folder }),
        ...(session.note === undefined ? {} : { note: short(session.note) }),
        session,
      });
    },

    task(id, title, state, note, folder, session) {
      put({
        kind: "task",
        id,
        at: now(),
        title,
        state,
        ...defined({ folder }),
        ...(session?.sessionId === undefined ? {} : { sessionId: session.sessionId }),
        ...(session?.harness === undefined ? {} : { harness: session.harness }),
        ...(session?.userChat === true ? { userChat: true } : {}),
        ...(note === undefined || note.trim() === "" ? {} : { note: short(note) }),
      });
    },

    asked(text) {
      const at = now();
      asked += 1;
      put({ kind: "asked", id: `${at}-${asked}`, at, title: short(text) });
    },

    entries() {
      prune();
      return entries.map((entry) => ({ ...entry }));
    },

    sessions() {
      prune();
      return entries.flatMap((entry) => (entry.session === undefined ? [] : [entry.session]));
    },

    flush() {
      if (timer !== undefined) {
        clearTimeout(timer);
        write();
      }
      return writing;
    },
  };
}
