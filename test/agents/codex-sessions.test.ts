import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  codexOpenSession,
  codexOpenSessions,
  codexServiceSocket,
} from "../../src/agents/codex-sessions.js";

describe("a Codex thread as an open session", () => {
  const thread = (status: unknown, more: Record<string, unknown> = {}) => ({
    id: "t1",
    name: null,
    preview: "fix the login",
    cwd: "/code/app",
    status,
    ...more,
  });

  it("says whether it works, needs the user, rests or failed", () => {
    expect(codexOpenSession(thread({ type: "active", activeFlags: [] }))).toEqual({
      sessionId: "t1",
      state: "working",
      folder: "/code/app",
      name: undefined,
    });
    expect(
      codexOpenSession(thread({ type: "active", activeFlags: ["waitingOnApproval"] })),
    ).toMatchObject({ state: "approval", needs: "permission" });
    expect(
      codexOpenSession(thread({ type: "active", activeFlags: ["waitingOnUserInput"] })),
    ).toMatchObject({ state: "approval", needs: "answer" });
    expect(codexOpenSession(thread({ type: "idle" }, { name: " api work " }))).toMatchObject({
      state: "idle",
      name: "api work",
    });
    expect(codexOpenSession(thread({ type: "systemError" }))).toMatchObject({
      state: "waiting",
      failed: true,
    });
  });

  it("leaves out threads that aren't the user's open sessions", () => {
    expect(codexOpenSession(thread({ type: "notLoaded" }))).toBeUndefined();
    expect(codexOpenSession(thread({ type: "somethingNew" }))).toBeUndefined();
    expect(codexOpenSession(thread({ type: "idle" }, { parentThreadId: "t0" }))).toBeUndefined();
    expect(codexOpenSession(thread({ type: "idle" }, { ephemeral: true }))).toBeUndefined();
    expect(codexOpenSession({ name: "no id" })).toBeUndefined();
  });

  it("finds the shared service's socket under CODEX_HOME", () => {
    expect(codexServiceSocket({ CODEX_HOME: "/x/codex" })).toBe(
      join("/x/codex", "app-server-control", "app-server-control.sock"),
    );
  });
});

// Node listens on a socket file only on macOS and Linux: Windows has named pipes instead.
const onSockets = describe.skipIf(process.platform === "win32");

onSockets("Codex's open sessions from its shared service", () => {
  let home: string;
  let server: Server | undefined;
  let methods: string[];

  beforeEach(async () => {
    // A socket's path holds at most 103 bytes on macOS, and its temporary folder takes about
    // half of them: the service's socket under it wouldn't fit, so CODEX_HOME is under /tmp.
    home = await mkdtemp(join("/tmp", "codex-home-"));
    methods = [];
  });

  afterEach(async () => {
    await new Promise<void>((done) => (server === undefined ? done() : server.close(() => done())));
    server = undefined;
    await rm(home, { recursive: true, force: true });
  });

  /** A fake Codex service that answers on the socket; `quiet` answers nothing. */
  async function service({ quiet = false } = {}) {
    const socket = codexServiceSocket({ CODEX_HOME: home });
    await mkdir(join(home, "app-server-control"));
    server = createServer();
    const sockets = new WebSocketServer({ server });
    sockets.on("connection", (connection) => {
      connection.on("message", (data) => {
        const message = JSON.parse(data.toString()) as {
          id?: number;
          method: string;
          params?: { threadId?: string };
        };
        methods.push(message.method);
        if (quiet || message.id === undefined) return;
        const reply = (result: unknown) =>
          connection.send(JSON.stringify({ id: message.id, result }));
        switch (message.method) {
          case "initialize":
            // Codex may talk first; a reader ignores it.
            connection.send(JSON.stringify({ method: "thread/status/changed", params: {} }));
            return reply({ userAgent: "codex" });
          case "thread/loaded/list":
            return reply({ data: ["t1", "t2"], nextCursor: null });
          case "thread/read":
            return reply({
              thread:
                message.params?.threadId === "t1"
                  ? { id: "t1", cwd: "/code/app", status: { type: "active", activeFlags: [] } }
                  : { id: "t2", cwd: "/code/app", parentThreadId: "t1", status: { type: "idle" } },
            });
          default:
            connection.send(JSON.stringify({ id: message.id, error: { message: "no" } }));
        }
      });
    });
    await new Promise<void>((done) => server?.listen(socket, done));
  }

  it("reads the open threads, and only reads", async () => {
    await service();
    expect(await codexOpenSessions({ env: { CODEX_HOME: home } })).toEqual([
      { sessionId: "t1", state: "working", folder: "/code/app", name: undefined, note: undefined },
    ]);
    expect(methods).toEqual([
      "initialize",
      "initialized",
      "thread/loaded/list",
      "thread/read",
      "thread/read",
    ]);
  });

  it("finds none open when the service isn't running", async () => {
    expect(await codexOpenSessions({ env: { CODEX_HOME: home } })).toEqual([]);
  });

  it("finds none open when a crashed service left its socket file behind", async () => {
    await mkdir(join(home, "app-server-control"));
    // Nothing listens on it: connecting is refused, as on a socket whose service is gone.
    await writeFile(codexServiceSocket({ CODEX_HOME: home }), "");
    expect(await codexOpenSessions({ env: { CODEX_HOME: home } })).toEqual([]);
  });

  it("can't tell when the service doesn't answer in time, or the reading is stopped", async () => {
    await service({ quiet: true });
    expect(await codexOpenSessions({ env: { CODEX_HOME: home }, timeoutMs: 100 })).toBeUndefined();
    const stopped = new AbortController();
    const reading = codexOpenSessions({ env: { CODEX_HOME: home }, signal: stopped.signal });
    stopped.abort();
    expect(await reading).toBeUndefined();
  });
});
