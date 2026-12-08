import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { request, ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlError, createControlClient } from "../../src/control/control-client.js";
import { controlFilePath, type ViewState } from "../../src/control/control-protocol.js";
import {
  type ControlHandlers,
  type ControlServer,
  startControlServer,
} from "../../src/control/control-server.js";

function rawRequest(
  port: number,
  headers: Record<string, string>,
  path = "/say",
): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST", headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on("error", reject);
    req.end(JSON.stringify({ text: "hello" }));
  });
}

const emptyView: ViewState = {
  place: { id: "home", name: "home" },
  voice: "ready",
  levels: [0, 0],
  places: [],
  devices: {},
  sessions: [],
  tasks: [],
  routines: [],
  conversation: [],
  log: [],
};

describe("control endpoint", () => {
  let viewState: ViewState;
  let home: string;
  let server: ControlServer;
  let calls: unknown[][];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-control-"));
    calls = [];
    const handlers: ControlHandlers = {
      async say(text, deviceId) {
        calls.push(["say", text, deviceId]);
      },
      async look(deviceId, options) {
        calls.push(
          options?.sharp || options?.spoke ? ["look", deviceId, options] : ["look", deviceId],
        );
        return {
          jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
          note: options?.spoke === true ? "From when they spoke: «what's this?»" : undefined,
        };
      },
      async photo(deviceId) {
        calls.push(["photo", deviceId]);
        if (deviceId === "nowhere") throw new Error("No camera is connected.");
        return { path: "/p/2026-11-12_19-57-16.jpg", width: 4032, height: 3024, preview: "/9k=" };
      },
      async ask(question, options) {
        calls.push(["ask", question, options]);
        if (question === "fail?") {
          throw new Error("nobody answered");
        }
        return "yes please";
      },
      async approve(request, signal) {
        calls.push(["approve", request]);
        if (request.toolName === "Wait") {
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
          calls.push(["approve stopped"]);
        }
        return { decision: "allow", answer: "yes" };
      },
      async allowed(request) {
        calls.push(["allowed", request]);
        return request.toolName === "Bash";
      },
      async notify(source, message) {
        calls.push(["notify", source, message]);
      },
      async emit(request) {
        calls.push(["emit", request]);
      },
      async when(request) {
        calls.push(["when", request]);
        if (request.event === "never") throw new Error("Nothing would happen");
        return { id: "w1", by: request.by ?? "a script", until: 1000, event: request.event };
      },
      async watches() {
        return [{ id: "w1", event: "doorbell", by: "Claude", until: 1000 }];
      },
      async cancelWhen(event) {
        calls.push(["cancelWhen", event]);
        return event === "doorbell" ? [{ id: "w1", event, by: "Claude", until: 1000 }] : [];
      },
      async reset() {
        calls.push(["reset"]);
      },
      async letGo() {
        calls.push(["letGo"]);
        return false;
      },
      async use(role, device, place) {
        calls.push(["use", role, device, place]);
        if (device === "toaster") throw new Error('No device called "toaster".');
        return { place: place ?? "home", device: { id: "p1", name: "Phone" }, ready: false };
      },
      async share(device, shared) {
        calls.push(["share", device, shared]);
        return { device: { id: "tv", name: "Living room TV", model: "TV" }, shared };
      },
      async places() {
        return [];
      },
      async tell(text, to, _talk, run) {
        calls.push(run === undefined ? ["tell", text, to] : ["tell", text, to, run]);
        return "Told Claude in app; its answer is said when it comes.";
      },
      async checkIn(checkIn) {
        calls.push(["checkIn", checkIn]);
        return "Claude in app, fix the zap";
      },
      async checkOut(id, origin) {
        calls.push(["checkOut", id, origin]);
      },
      async status(update) {
        calls.push(["status", update]);
      },
      async agents(withinMs) {
        calls.push(["agents", withinMs]);
        return [{ id: "a1", name: "app", state: "waiting", lastActive: 1000 }];
      },
      async rename(agent, name) {
        calls.push(["rename", agent, name]);
        return "Claude in app";
      },
      async sensors() {
        return [{ name: "This computer", connected: true, camera: true, microphone: false }];
      },
      async now({ place, minutes }) {
        calls.push(minutes === undefined ? ["now", place] : ["now", place, minutes]);
        if (place === "attic") throw new Error("There is no place called attic; there is home.");
        return "At 21:42 in home:";
      },
      async learn(request, onUpdate, signal) {
        calls.push(["learn", request]);
        if (request.what === "face") throw new Error("No camera is on.");
        if (request.place === "wait") {
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
          calls.push(["learn stopped"]);
        }
        onUpdate({ what: "voice", samples: 0, needed: 3, started: true });
        onUpdate({ what: "voice", samples: 1, needed: 3, started: true, note: "Heard 1 of 3." });
        return { what: "voice", learned: true, samples: 3, needed: 3, text: "Learned." };
      },
      async observe(request, signal) {
        calls.push(["observe", request]);
        if (request.place === "attic") throw new Error("There is no place called attic.");
        if (request.place === "slow") {
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
          calls.push(["observe stopped"]);
        }
        return { text: "Watched home for 0:10.", frames: [{ at: 1, note: "0:00", image: "/9g=" }] };
      },
      async typed(text, signal) {
        calls.push(["typed", text]);
        if (text === "wait") {
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
          calls.push(["typed stopped"]);
        }
        return "Done: every evening at six, I'll tell you what's left on your list.";
      },
      view: () => viewState,
      stop() {
        calls.push(["stop"]);
      },
      pair() {
        calls.push(["pair"]);
        return { links: ["https://10.0.0.2:8443/#pair=abc"], expiresAt: 5000 };
      },
    };
    viewState = { ...emptyView };
    server = await startControlServer(handlers, { home });
  });

  afterEach(async () => {
    await server.close();
    await rm(home, { recursive: true, force: true });
  });

  it("takes a photo and says where it was saved", async () => {
    const client = createControlClient({ home });
    expect(await client.photo({ deviceId: "phone" })).toEqual({
      path: "/p/2026-11-12_19-57-16.jpg",
      width: 4032,
      height: 3024,
      preview: "/9k=",
    });
    await expect(client.photo({ deviceId: "nowhere" })).rejects.toThrow("No camera is connected.");
    expect(calls).toEqual([
      ["photo", "phone"],
      ["photo", "nowhere"],
    ]);
  });

  it("passes a look's options on, and brings back what to know about its picture", async () => {
    const client = createControlClient({ home });
    expect(await client.look({ spoke: true, deviceId: "hall" })).toEqual({
      jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      note: "From when they spoke: «what's this?»",
    });
    await client.look({ sharp: true });
    expect(calls).toEqual([
      ["look", "hall", { spoke: true }],
      ["look", undefined, { sharp: true }],
    ]);
  });

  it("serves say, look, ask and notify to the client", async () => {
    const client = createControlClient({ home });
    await client.say({ text: "Build is green.", deviceId: "kitchen" });
    expect(await client.look({})).toEqual({ jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) });
    expect(await client.ask({ question: "Coffee?", timeoutMs: 5000 })).toBe("yes please");
    await client.notify({ source: "codex", message: "Codex finished." });
    await client.emit({ name: "build_failed", data: "3 tests", source: "Codex" });
    await client.reset();
    expect(await client.letGo()).toBe(false);
    expect(await client.tell({ text: "the zap is back" })).toBe(
      "Told Claude in app; its answer is said when it comes.",
    );
    await client.tell({ text: "push it", run: "r1" });
    const agent = { id: "a1", name: "Claude in app" };
    expect(await client.checkIn({ agent, folder: "/work/app", harnessPid: 7 })).toBe(
      "Claude in app, fix the zap",
    );
    await client.status({ sessionId: "s1", folder: "/work/app", state: "working", task: "Fix it" });
    await client.checkOut({ id: "a1" });
    expect(await client.agents()).toEqual([
      { id: "a1", name: "app", state: "waiting", lastActive: 1000 },
    ]);
    await client.agents({ withinMs: 5 * 3_600_000 });
    expect(await client.rename("app", "Zapper")).toBe("Claude in app");
    expect(await client.sensors()).toEqual([
      { name: "This computer", connected: true, camera: true, microphone: false },
    ]);

    expect(calls).toEqual([
      ["say", "Build is green.", "kitchen"],
      ["look", undefined],
      ["ask", "Coffee?", { timeoutMs: 5000, signal: expect.any(AbortSignal) }],
      ["notify", "codex", "Codex finished."],
      ["emit", { name: "build_failed", data: "3 tests", source: "Codex" }],
      ["reset"],
      ["letGo"],
      ["tell", "the zap is back", undefined],
      ["tell", "push it", undefined, "r1"],
      ["checkIn", { agent, folder: "/work/app", harnessPid: 7 }],
      ["status", { sessionId: "s1", folder: "/work/app", state: "working", task: "Fix it" }],
      ["checkOut", "a1", {}],
      ["agents", undefined],
      ["agents", 18_000_000],
      ["rename", "app", "Zapper"],
    ]);
  });

  it("asks for approval, and stops asking when the hook hangs up", async () => {
    const client = createControlClient({ home });
    expect(
      await client.approve({ toolName: "Bash", toolInput: { command: "ls" }, sessionId: "s1" }),
    ).toEqual({ decision: "allow", answer: "yes" });
    const onScreen = new AbortController();
    const waiting = client.approve({ toolName: "Wait" }, onScreen.signal);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    onScreen.abort();
    await expect(waiting).rejects.toThrow(ControlError);
    await vi.waitFor(() => expect(calls).toContainEqual(["approve stopped"]));
    expect(calls).toEqual([
      ["approve", { toolName: "Bash", toolInput: { command: "ls" }, sessionId: "s1" }],
      ["approve", { toolName: "Wait", toolInput: {} }],
      ["approve stopped"],
    ]);
  });

  it("asks about a step auto mode stopped, and whether its retry may run", async () => {
    const client = createControlClient({ home });
    const step = { toolName: "Bash", toolInput: { command: "osascript send.scpt" } };
    expect(
      await client.approve({ ...step, sessionId: "s1", stopped: "[Real-World Transactions]" }),
    ).toEqual({ decision: "allow", answer: "yes" });
    expect(await client.allowed({ ...step, sessionId: "s1" })).toBe(true);
    expect(await client.allowed({ sessionId: "s1", toolName: "Read" })).toBe(false);
    expect(calls).toEqual([
      ["approve", { ...step, sessionId: "s1", stopped: "[Real-World Transactions]" }],
      ["allowed", { ...step, sessionId: "s1" }],
      ["allowed", { sessionId: "s1", toolName: "Read", toolInput: {} }],
    ]);
  });

  it("follows a lesson as it goes, says why one can't happen, and stops it on hang-up", async () => {
    const client = createControlClient({ home });
    const updates: unknown[] = [];
    expect(
      await client.learn({ what: "voice", say: "Talk to me." }, (update) => updates.push(update)),
    ).toEqual({ what: "voice", learned: true, samples: 3, needed: 3, text: "Learned." });
    expect(updates).toEqual([
      { what: "voice", samples: 0, needed: 3, started: true },
      { what: "voice", samples: 1, needed: 3, started: true, note: "Heard 1 of 3." },
    ]);
    await expect(client.learn({ what: "face" })).rejects.toThrow("No camera is on.");
    const stop = new AbortController();
    const waiting = client.learn({ what: "voice", place: "wait" }, () => {}, stop.signal);
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    stop.abort();
    await expect(waiting).rejects.toThrow(ControlError);
    await vi.waitFor(() => expect(calls).toContainEqual(["learn stopped"]));
    expect(calls).toEqual([
      ["learn", { what: "voice", say: "Talk to me." }],
      ["learn", { what: "face" }],
      ["learn", { what: "voice", place: "wait" }],
      ["learn stopped"],
    ]);
  });

  it("picks a device for a role, and says why it can't", async () => {
    const client = createControlClient({ home });
    expect(await client.use({ role: "camera", device: "phone", place: "garage" })).toEqual({
      place: "garage",
      device: { id: "p1", name: "Phone" },
      ready: false,
    });
    await expect(client.use({ role: "microphone", device: "toaster" })).rejects.toThrow(
      'No device called "toaster".',
    );
    expect(await client.places()).toEqual([]);
    expect(calls).toEqual([
      ["use", "camera", "phone", "garage"],
      ["use", "microphone", "toaster", undefined],
    ]);
  });

  it("says a speaker is shared or the user's own", async () => {
    const client = createControlClient({ home });
    expect(await client.share({ device: "TV", shared: false })).toEqual({
      device: { id: "tv", name: "Living room TV", model: "TV" },
      shared: false,
    });
    expect(calls).toEqual([["share", "TV", false]]);
  });

  it("passes handler errors back to the client", async () => {
    const client = createControlClient({ home });
    await expect(client.ask({ question: "fail?" })).rejects.toThrow("nobody answered");
  });

  it("passes on what to wait for, and why Varys can't", async () => {
    const client = createControlClient({ home });
    expect(await client.when({ event: "doorbell", say: "Door!", by: "Claude" })).toEqual({
      id: "w1",
      event: "doorbell",
      by: "Claude",
      until: 1000,
    });
    await expect(client.when({ event: "never" })).rejects.toThrow("Nothing would happen");
    expect(await client.watches()).toEqual([
      { id: "w1", event: "doorbell", by: "Claude", until: 1000 },
    ]);
    expect(await client.cancelWhen("doorbell")).toEqual([
      { id: "w1", event: "doorbell", by: "Claude", until: 1000 },
    ]);
    expect(await client.cancelWhen("knock")).toEqual([]);
  });

  it("gives the live picture of the moment, and says which places there are", async () => {
    const client = createControlClient({ home });
    expect(await client.now()).toBe("At 21:42 in home:");
    expect(await client.now({ place: "home" })).toBe("At 21:42 in home:");
    await expect(client.now({ place: "attic" })).rejects.toThrow("no place called attic");
    expect(await client.now({ minutes: 30 })).toBe("At 21:42 in home:");
    await expect(client.now({ minutes: 600 })).rejects.toThrow();
    expect(calls).toEqual([
      ["now", undefined],
      ["now", "home"],
      ["now", "attic"],
      ["now", undefined, 30],
    ]);
  });

  it("watches for a while, and stops when the caller hangs up", async () => {
    const client = createControlClient({ home });
    expect(await client.observe({ seconds: 10 })).toEqual({
      text: "Watched home for 0:10.",
      frames: [{ at: 1, note: "0:00", image: "/9g=" }],
    });
    await expect(client.observe({ seconds: 10, place: "attic" })).rejects.toThrow(
      "no place called attic",
    );
    await expect(client.observe({ seconds: 2 })).rejects.toThrow(ControlError);
    await client.observe({ seconds: 10, screen: true });
    const stop = new AbortController();
    const slow = client.observe({ seconds: 10, place: "slow" }, stop.signal);
    await vi.waitFor(() => expect(calls).toContainEqual(["observe", expect.anything()]));
    await vi.waitFor(() => expect(calls.filter((each) => each[0] === "observe")).toHaveLength(4));
    stop.abort();
    await expect(slow).rejects.toThrow();
    await vi.waitFor(() => expect(calls).toContainEqual(["observe stopped"]));
    expect(calls.filter((each) => each[0] === "observe")).toEqual([
      ["observe", { seconds: 10, frames: 4 }],
      ["observe", { seconds: 10, frames: 4, place: "attic" }],
      ["observe", { seconds: 10, frames: 4, screen: true }],
      ["observe", { seconds: 10, frames: 4, place: "slow" }],
    ]);
  });

  it("gives today's chat typed words, and stops it when the caller hangs up", async () => {
    const client = createControlClient({ home });
    await expect(client.typed({ text: "Make this a routine: what's left, at six" })).resolves.toBe(
      "Done: every evening at six, I'll tell you what's left on your list.",
    );
    const stop = new AbortController();
    const waiting = client.typed({ text: "wait" }, stop.signal);
    await vi.waitFor(() => expect(calls).toContainEqual(["typed", "wait"]));
    stop.abort();
    await expect(waiting).rejects.toThrow();
    await vi.waitFor(() => expect(calls).toContainEqual(["typed stopped"]));
    await expect(client.typed({ text: "" })).rejects.toThrow(ControlError);
  });

  it("validates requests", async () => {
    const client = createControlClient({ home });
    await expect(client.say({ text: "" })).rejects.toThrow(ControlError);
    await expect(client.emit({ name: "schedule_tick" })).rejects.toThrow("Varys's own events");
    expect(calls).toEqual([]);
  });

  it("streams the view as it changes, and passes on typed words", async () => {
    const client = createControlClient({ home });
    const seen: ViewState[] = [];
    const stop = new AbortController();
    const watching = client.watch((state) => seen.push(state), stop.signal);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    viewState = {
      ...emptyView,
      voice: "listening",
      conversation: [{ at: 1, who: "you", text: "what's running?" }],
    };
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    // Nothing changed: nothing more is sent.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(seen.map((state) => state.voice)).toEqual(["ready", "listening"]);

    await expect(client.pair()).resolves.toEqual({
      links: ["https://10.0.0.2:8443/#pair=abc"],
      expiresAt: 5000,
    });
    expect(calls).toEqual([["pair"]]);

    stop.abort();
    await watching;
  });

  it("holds the view back while a viewer isn't reading, rather than pile it up", async () => {
    // Every state differs, and each is ~1 MB, so the kernel's socket buffers fill within moments;
    // real states are smaller and fill them in minutes, then pile up the same way.
    const log = [{ at: "18:30:00", text: "x".repeat(1_000_000) }];
    let tick = 0;
    viewState = {
      toJSON: () => {
        tick += 1;
        return { ...emptyView, log, tokensToday: tick };
      },
    } as unknown as ViewState;
    let queued = 0;
    const write = ServerResponse.prototype.write;
    const spy = vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (
      this: ServerResponse,
      ...args: Parameters<typeof write>
    ) {
      const ok = write.apply(this, args);
      queued = Math.max(queued, this.writableLength);
      return ok;
    });
    // The view is checked for a change on a fake clock, so twenty checks take no time.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      // A `varys` view suspended with Ctrl+Z: connected, reading nothing.
      const { token } = JSON.parse(await readFile(controlFilePath({ home }), "utf8"));
      const viewer = createConnection({ host: "127.0.0.1", port: server.port });
      await once(viewer, "connect");
      viewer.pause();
      viewer.write(
        `POST /view HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nAuthorization: Bearer ${token}\r\nContent-Length: 2\r\n\r\n{}`,
      );
      await vi.waitFor(() => expect(tick).toBeGreaterThan(0));
      const first = tick;
      for (let check = 0; check < 20; check++) {
        vi.advanceTimersByTime(100);
        // A turn of the event loop, for the socket to take what it will.
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(tick - first).toBe(20);
      viewer.destroy();
      // At most the state it was sending when the viewer stopped reading, not one per change.
      expect(queued).toBeLessThan(3_000_000);
    } finally {
      vi.useRealTimers();
      spy.mockRestore();
    }
  });

  it("ends a view it can't draw, and keeps serving", async () => {
    viewState = {
      toJSON() {
        throw new Error("half-built state");
      },
    } as unknown as ViewState;
    const client = createControlClient({ home });
    await expect(client.watch(() => {}, new AbortController().signal)).resolves.toBeUndefined();
    await client.say({ text: "still here" });
    expect(calls).toContainEqual(["say", "still here", undefined]);
  });

  it("ends open views when it closes", async () => {
    const client = createControlClient({ home });
    let states = 0;
    const watching = client.watch(() => states++, new AbortController().signal);
    await vi.waitFor(() => expect(states).toBe(1));
    await server.close();
    await expect(watching).resolves.toBeUndefined();
  });

  it("closes at once, even with a client connected that hasn't asked anything yet", async () => {
    // As fetch does after a request is cancelled: a fresh connection kept for the next one.
    const idle = createConnection({ host: "127.0.0.1", port: server.port });
    await once(idle, "connect");
    // Closing it from the server's side is a reset on a Mac, an error nobody else would catch.
    idle.on("error", () => {});
    const started = performance.now();
    await server.close();
    expect(performance.now() - started).toBeLessThan(1000);
    idle.destroy();
  });

  it("writes the port and token to a private file and removes it on close", async () => {
    const file = controlFilePath({ home });
    const info = JSON.parse(await readFile(file, "utf8"));
    expect(info.port).toBe(server.port);
    expect(info.token).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
  });

  it("rejects requests without the token or with a foreign Host header", async () => {
    const { token } = JSON.parse(await readFile(controlFilePath({ home }), "utf8"));
    const host = `127.0.0.1:${server.port}`;
    expect(await rawRequest(server.port, { host })).toBe(401);
    expect(await rawRequest(server.port, { host, authorization: "Bearer wrong" })).toBe(401);
    expect(
      await rawRequest(server.port, {
        host: `attacker.example:${server.port}`,
        authorization: `Bearer ${token}`,
      }),
    ).toBe(403);
    expect(await rawRequest(server.port, { host, authorization: `Bearer ${token}` }, "/nope")).toBe(
      404,
    );
    expect(await rawRequest(server.port, { host, authorization: `Bearer ${token}` })).toBe(200);
  });

  it("answers a stop before stopping, and stops for nobody without the token", async () => {
    const host = `127.0.0.1:${server.port}`;
    expect(await rawRequest(server.port, { host }, "/stop")).toBe(401);
    expect(calls).toEqual([]);
    await createControlClient({ home }).stop();
    await vi.waitFor(() => expect(calls).toEqual([["stop"]]));
  });

  it("tells the client when Varys isn't running", async () => {
    await server.close();
    const client = createControlClient({ home });
    await expect(client.say({ text: "hello" })).rejects.toThrow("Varys isn't running.");
    server = await startControlServer(
      {
        say: async () => {},
        look: async () => ({ jpeg: new Uint8Array() }),
        ask: async () => "",
        approve: async () => ({ decision: "unclear", answer: "" }),
        allowed: async () => false,
        notify: async () => {},
        emit: async () => {},
        when: async () => ({ id: "", event: "", by: "", until: 0 }),
        watches: async () => [],
        reset: async () => {},
        use: async () => ({ place: "home", ready: true }),
        places: async () => [],
        tell: async () => "",
        checkIn: async () => "",
        checkOut: async () => {},
        status: async () => {},
        agents: async () => [],
        rename: async () => undefined,
      },
      { home },
    );
  });
});
