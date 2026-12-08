import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { errorCode } from "../core/unknown.js";
import type { OpenSession } from "./kind.js";

// Codex's own list of its open sessions: the shared Codex service that `codex` and `codex queue`
// use keeps every open thread loaded, and answers `thread/loaded/list` and `thread/read` on its
// socket. Varys only reads: it never starts the service, a thread or a turn. A session started
// without the service (`codex --no-daemon`) isn't in it, and is known from its hooks alone.

/** Where the shared Codex service listens, under CODEX_HOME (~/.codex by default). */
export function codexServiceSocket(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.CODEX_HOME || join(homedir(), ".codex");
  return join(home, "app-server-control", "app-server-control.sock");
}

const thread = z.object({
  id: z.string().min(1).max(128),
  name: z.string().max(200).nullish(),
  cwd: z.string().max(4096).nullish(),
  parentThreadId: z.string().nullish(),
  ephemeral: z.boolean().nullish(),
  status: z.object({ type: z.string(), activeFlags: z.array(z.string()).nullish() }).nullish(),
});

/** One thread as `thread/read` gives it, as an open session; undefined when it isn't one. */
export function codexOpenSession(item: unknown): OpenSession | undefined {
  const parsed = thread.safeParse(item);
  if (!parsed.success) return undefined;
  const { id, name, cwd, parentThreadId, ephemeral, status } = parsed.data;
  // A subagent's thread is part of its parent's work, not a session of the user's.
  if (parentThreadId != null || ephemeral === true) return undefined;
  const state = stateOf(status?.type, status?.activeFlags ?? []);
  if (state === undefined) return undefined;
  return {
    sessionId: id,
    ...state,
    folder: cwd ?? undefined,
    name: name?.trim() || undefined,
  };
}

function stateOf(
  type: string | undefined,
  flags: readonly string[],
): Pick<OpenSession, "state" | "needs" | "failed"> | undefined {
  switch (type) {
    case "active":
      if (flags.includes("waitingOnApproval")) return { state: "approval", needs: "permission" };
      if (flags.includes("waitingOnUserInput")) return { state: "approval", needs: "answer" };
      return { state: "working" };
    case "idle":
      return { state: "idle" };
    case "systemError":
      return { state: "waiting", failed: true };
    default:
      // Not loaded, or a state this version of Varys doesn't know: not open.
      return undefined;
  }
}

const loaded = z.object({ data: z.array(z.string().min(1).max(128)) });
const read = z.object({ thread: z.unknown() });
const answer = z.object({
  id: z.number(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});

/** At most this many threads are read, so a long list costs little. */
const maxThreads = 50;

/**
 * What connecting says when nothing listens: the socket is gone, or left behind by a service that
 * crashed. No service, so no session is open through it.
 */
const noService = new Set(["ENOENT", "ECONNREFUSED", "ENOTSOCK"]);

/**
 * Codex's open sessions, from its shared service; none when the service isn't running, and
 * undefined when it can't tell. Never throws.
 */
export async function codexOpenSessions(
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<OpenSession[] | undefined> {
  const socket = codexServiceSocket(options.env);
  // No service, so no session is open through it; nothing to start.
  if (!existsSync(socket)) return [];
  // Loaded only here: agents' hooks load this file through the list of agent kinds, and never
  // call it.
  const { default: WebSocket } = await import("ws");
  if (options.signal?.aborted === true) return undefined;

  return new Promise((resolve) => {
    let settled = false;
    let nextId = 1;
    const waiting = new Map<number, (result: unknown) => void>();
    const connection = new WebSocket(`ws+unix:${socket}:/`);

    const finish = (sessions: OpenSession[] | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
      connection.terminate();
      resolve(sessions);
    };
    const stop = () => finish(undefined);
    const timer = setTimeout(stop, options.timeoutMs ?? 5000);
    options.signal?.addEventListener("abort", stop, { once: true });

    const call = (method: string, params: unknown): Promise<unknown> =>
      new Promise((done, fail) => {
        const id = nextId++;
        waiting.set(id, (reply) => {
          const parsed = answer.safeParse(reply);
          if (!parsed.success || parsed.data.error !== undefined) fail(new Error(method));
          else done(parsed.data.result);
        });
        connection.send(JSON.stringify({ id, method, params }));
      });

    connection.on("message", (data) => {
      let message: unknown;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      const id = answer.safeParse(message).data?.id;
      // Requests and notifications from Codex aren't for a reader.
      if (id === undefined) return;
      waiting.get(id)?.(message);
      waiting.delete(id);
    });
    let opened = false;
    connection.on("error", (error) =>
      finish(!opened && noService.has(errorCode(error) ?? "") ? [] : undefined),
    );
    connection.on("close", stop);
    connection.on("open", async () => {
      opened = true;
      try {
        await call("initialize", {
          clientInfo: { name: "varys", title: "Varys", version: "0" },
        });
        connection.send(JSON.stringify({ method: "initialized" }));
        const ids = loaded.parse(await call("thread/loaded/list", {})).data.slice(0, maxThreads);
        const threads = await Promise.all(
          ids.map(async (threadId) => read.parse(await call("thread/read", { threadId })).thread),
        );
        finish(threads.flatMap((each) => codexOpenSession(each) ?? []));
      } catch {
        finish(undefined);
      }
    });
  });
}
