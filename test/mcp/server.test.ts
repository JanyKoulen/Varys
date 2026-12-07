import { getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  type ControlClient,
  ControlError,
  NotRunningError,
} from "../../src/control/control-client.js";
import {
  askerName,
  createMcpHandler,
  serveMcp,
  sessionInstructions,
} from "../../src/mcp/server.js";
import { offeredTo, tools } from "../../src/mcp/tools.js";

function fakeClient(fail = false) {
  const calls: unknown[][] = [];
  const client: ControlClient = {
    async say(request) {
      calls.push(["say", request]);
      if (fail) {
        throw new ControlError("Varys isn't running.");
      }
      return {};
    },
    async look(request) {
      calls.push(["look", request]);
      return {
        jpeg: new Uint8Array([0xff, 0xd8]),
        note:
          request.spoke === true
            ? "The camera's picture from when the user last spoke, 4 s ago."
            : undefined,
      };
    },
    async photo(request) {
      calls.push(["photo", request]);
      return {
        path: "/home/me/Pictures/Varys/2026-11-12_19-57-16.jpg",
        width: 4032,
        height: 3024,
        preview: "/9k=",
      };
    },
    async ask(request) {
      calls.push(["ask", request]);
      return "the blue one";
    },
    async approve() {
      return { decision: "unclear", answer: "" };
    },
    async allowed() {
      return false;
    },
    async notify() {},
    async emit(request) {
      calls.push(["emit", request]);
    },
    async when(request) {
      calls.push(["when", request]);
      const { sendOk: _, ...asked } = request;
      return { id: "w1", by: "Claude", until: Date.now() + 3_600_000, ...asked };
    },
    async now(request) {
      calls.push(["now", request]);
      return "At 21:42 in home:\n- In view (desk): someone, since 21:40.";
    },
    async observe(request) {
      calls.push(["observe", request]);
      return {
        text: "Watched home for 3:00.",
        frames: [
          { at: 1, note: "0:00 (21:40:00): nobody in view, still", image: "/9g=" },
          { at: 2, note: "1:10 (21:41:10): someone in view, moving", image: "/9k=" },
        ],
      };
    },
    async watches() {
      return [{ id: "w2", event: "person_entered", by: "Claude", until: 0 }];
    },
    async cancelWhen(event) {
      calls.push(["cancelWhen", event]);
      return event === "doorbell"
        ? [{ id: "w1", event, say: "Someone's at the door.", by: "Claude", until: 0 }]
        : [];
    },
    async reset() {},
    async stop() {},
    async letGo() {
      return true;
    },
    async use() {
      return { place: "home", ready: true };
    },
    async share({ device, shared }) {
      return { device: { id: "tv", name: device }, shared };
    },
    async places() {
      return [];
    },
    async nearby() {
      return [];
    },
    async tell(request) {
      calls.push(["tell", request]);
      return "Told app.";
    },
    async checkIn(request) {
      calls.push(["checkIn", request]);
      return request.name ?? request.agent.name;
    },
    async checkOut(request) {
      calls.push(["checkOut", request]);
    },
    async status() {},
    async agents() {
      return [];
    },
    async rename() {
      return undefined;
    },
    async sensors() {
      return [];
    },
    async handOff(request) {
      calls.push(["handOff", request]);
      return `Started in ${request.project}.`;
    },
    async openChat(request) {
      calls.push(["openChat", request]);
      return "Opened a new chat in the user's Claude app.";
    },
    async screen(request) {
      calls.push(["screen", request]);
      return 'Scrolled down a page.\nNow: Safari, window "News".';
    },
    async typed(request) {
      calls.push(["typed", request]);
      return "";
    },
    async pair() {
      return { links: [], expiresAt: 0 };
    },
    async watch() {},
    async learn(request) {
      calls.push(["learn", request]);
      return request.what === "voice"
        ? {
            what: "voice",
            learned: true,
            samples: 3,
            needed: 3,
            text: "Varys knows your voice now.",
          }
        : {
            what: "face",
            learned: false,
            samples: 1,
            needed: 5,
            text: "Didn't learn your face: it saw 1 of 5 clear looks in 30 seconds. Face the camera, head on.",
          };
    },
  };
  return { client, calls };
}

function call(id: number, method: string, params?: Record<string, unknown>) {
  return { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) };
}

describe("MCP handler", () => {
  it("initializes with the client's protocol version when supported", async () => {
    const handle = createMcpHandler({ client: fakeClient().client, version: "1.2.3" });
    expect(await handle(call(1, "initialize", { protocolVersion: "2025-06-18" }))).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "varys", version: "1.2.3" },
      },
    });
    const fallback = (await handle(call(2, "initialize", { protocolVersion: "1999-01-01" }))) as {
      result: { protocolVersion: string };
    };
    expect(fallback.result.protocolVersion).toBe("2025-11-25");
  });

  it("tells a session the user opened what each of its tools is for, within Claude Code's 2 KB", () => {
    // Where tools are found by search, the instructions are what says Varys has them.
    for (const tool of tools.filter((each) => offeredTo(each, true) && each.name !== "checkin")) {
      expect(sessionInstructions).toMatch(new RegExp(`\\b${tool.name}\\b`));
    }
    expect(new TextEncoder().encode(sessionInstructions).length).toBeLessThanOrEqual(2048);
  });

  it("keeps the instructions well under the cut, and calls Varys the agent's senses", () => {
    // Every session pays for them on every turn, and anything near 2 KB is cut.
    expect(new TextEncoder().encode(sessionInstructions).length).toBeLessThanOrEqual(1536);
    // Varys isn't a separate assistant: the agent does the work, as about-varys says.
    expect(sessionInstructions).not.toMatch(/assistant/);
  });

  it("lists the session the user opened, as a plain MCP server", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({
      client,
      version: "0",
      inbox: true,
      folder: "/home/alex/my-app",
      newId: () => "a1",
      harness: async () => ({ pid: 99, agent: "claude-code" }),
    });
    const init = (await handle(call(1, "initialize", { clientInfo: { name: "claude-code" } }))) as {
      result: { capabilities: unknown; instructions?: string };
    };
    // No channel: the user's words reach the session through Claude Code's own inbox.
    expect(init.result.capabilities).toEqual({ tools: {} });
    expect(init.result.instructions).toContain("they hear you only through Varys");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toContainEqual([
      "checkIn",
      {
        agent: { id: "a1", name: "my-app" },
        folder: "/home/alex/my-app",
        harnessPid: 99,
        harness: "claude-code",
      },
    ]);

    // Says and asks carry the session, so "the same agent" can find it.
    await handle(call(2, "tools/call", { name: "say", arguments: { text: "Done." } }));
    expect(calls).toContainEqual(["say", { text: "Done.", agent: { id: "a1", name: "my-app" } }]);
    // The live picture leaves the session itself out of the user's other sessions.
    await handle(call(3, "tools/call", { name: "now", arguments: {} }));
    expect(calls).toContainEqual(["now", { caller: "a1" }]);
    await handle.close();
    expect(calls.at(-1)).toEqual(["checkOut", { id: "a1" }]);
  });

  it("lists a session, which can rename itself", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({
      client,
      version: "0",
      inbox: true,
      folder: "/home/alex/site",
      newId: () => "a2",
      harness: async () => ({ pid: 7, agent: "codex" }),
      heartbeatMs: 5,
    });
    await handle(call(1, "initialize", { clientInfo: { name: "codex-mcp-client" } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const beats = calls.filter(([kind]) => kind === "checkIn");
    // It keeps checking in.
    expect(beats.length).toBeGreaterThan(1);
    expect(beats[0]?.[1]).toMatchObject({ agent: { name: "site" } });

    const response = (await handle(
      call(2, "tools/call", {
        name: "checkin",
        arguments: { name: "Codex on the docs", role: "Rewrites the README" },
      }),
    )) as { result: { content: { text: string }[] } };
    expect(response.result.content[0]?.text).toBe("Listed as Codex on the docs.");
    expect(calls).toContainEqual([
      "checkIn",
      {
        agent: { id: "a2", name: "site" },
        folder: "/home/alex/site",
        harnessPid: 7,
        harness: "codex",
        name: "Codex on the docs",
        role: "Rewrites the README",
      },
    ]);
    await handle(call(3, "tools/call", { name: "say", arguments: { text: "Hi." } }));
    expect(calls).toContainEqual([
      "say",
      { text: "Hi.", agent: { id: "a2", name: "Codex on the docs" } },
    ]);
    await handle.close();
  });

  it("checks in again under its folder name, not the name Varys handed back", async () => {
    const { client, calls } = fakeClient();
    client.checkIn = async (request) => {
      calls.push(["checkIn", request]);
      return `${request.name ?? request.agent.name}, fix the zap`;
    };
    const handle = createMcpHandler({
      client,
      version: "0",
      inbox: true,
      folder: "/home/alex/site",
      newId: () => "a3",
      harness: async () => ({ pid: 7, agent: "claude-code" }),
      heartbeatMs: 5,
    });
    await handle(call(1, "initialize", { clientInfo: { name: "claude-code" } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const beats = calls.filter(([kind]) => kind === "checkIn");
    expect(beats.length).toBeGreaterThan(1);
    for (const [, request] of beats) {
      expect(request).toMatchObject({ agent: { name: "site" } });
    }
    await handle(call(2, "tools/call", { name: "say", arguments: { text: "Hi." } }));
    expect(calls).toContainEqual([
      "say",
      { text: "Hi.", agent: { id: "a3", name: "site, fix the zap" } },
    ]);
    await handle.close();
  });

  it("keeps no more than one beat's listener while a session stays open", async () => {
    const { client } = fakeClient();
    // The signals the handler listens on, to count what each holds.
    const signals = new Set<AbortSignal>();
    const listen = AbortSignal.prototype.addEventListener;
    const spy = vi.spyOn(AbortSignal.prototype, "addEventListener").mockImplementation(function (
      this: AbortSignal,
      ...args
    ) {
      signals.add(this);
      listen.apply(this, args);
    });
    const handle = createMcpHandler({
      client,
      version: "0",
      inbox: true,
      folder: "/home/alex/site",
      newId: () => "a4",
      harness: async () => undefined,
      heartbeatMs: 1,
    });
    try {
      await handle(call(1, "initialize", { clientInfo: { name: "claude-code" } }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      for (const signal of signals) {
        expect(getEventListeners(signal, "abort").length).toBeLessThanOrEqual(1);
      }
    } finally {
      spy.mockRestore();
      await handle.close();
    }
  });

  it("doesn't check in Varys's own runs", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0" });
    await handle(call(1, "initialize", { clientInfo: { name: "claude-code" } }));
    const response = (await handle(
      call(2, "tools/call", { name: "checkin", arguments: { name: "Me" } }),
    )) as { result: { isError?: boolean } };
    expect(response.result.isError).toBe(true);
    await handle.close();
    expect(calls).toEqual([]);
  });

  it("tells the user which agent is asking", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0" });
    await handle(
      call(1, "initialize", {
        protocolVersion: "2025-06-18",
        clientInfo: { name: "claude-code", version: "2" },
      }),
    );
    await handle(call(2, "tools/call", { name: "ask", arguments: { question: "Which one?" } }));
    expect(calls).toEqual([["ask", { question: "Which one?", timeoutMs: 30_000, from: "Claude" }]]);
  });

  it("sends custom events for the user's routines", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0" });
    await handle(call(1, "initialize", { clientInfo: { name: "claude-code" } }));
    expect(
      await handle(
        call(2, "tools/call", {
          name: "emit",
          arguments: { event: "build_failed", data: "3 tests fail" },
        }),
      ),
    ).toMatchObject({ result: { content: [{ text: "Sent build_failed." }] } });
    expect(
      await handle(call(3, "tools/call", { name: "emit", arguments: { event: "person_entered" } })),
    ).toMatchObject({ result: { isError: true } });
    expect(
      await handle(call(4, "tools/call", { name: "emit", arguments: { event: "Build Failed" } })),
    ).toMatchObject({ result: { isError: true } });
    expect(calls.filter(([kind]) => kind === "emit")).toEqual([
      ["emit", { name: "build_failed", data: "3 tests fail", source: "Claude" }],
    ]);
  });

  it("doesn't let Varys's own runs emit, so a routine can't set itself off", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0", userSession: false });
    const list = (await handle(call(1, "tools/list"))) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((tool) => tool.name)).not.toContain("emit");
    expect(
      await handle(call(2, "tools/call", { name: "emit", arguments: { event: "again" } })),
    ).toMatchObject({ result: { isError: true } });
    expect(calls).toEqual([]);
  });

  it("keeps the tools loaded in Varys's own runs, so using one skips a search step", async () => {
    const { client } = fakeClient();
    type Listed = { result: { tools: { name: string; _meta?: Record<string, unknown> }[] } };
    const own = createMcpHandler({ client, version: "0", userSession: false, alwaysLoad: true });
    const ownTools = ((await own(call(1, "tools/list"))) as Listed).result.tools;
    expect(ownTools.map((tool) => tool.name)).toContain("look");
    for (const tool of ownTools) expect(tool._meta).toEqual({ "anthropic/alwaysLoad": true });
    // The user's own sessions keep only what reaches the user while they're away loaded, and
    // find the rest when needed, so they don't pay for every tool every turn.
    const theirs = createMcpHandler({ client, version: "0" });
    const theirTools = ((await theirs(call(2, "tools/list"))) as Listed).result.tools;
    const loaded = theirTools.filter((tool) => tool._meta?.["anthropic/alwaysLoad"] === true);
    expect(loaded.map((tool) => tool.name).sort()).toEqual(["ask", "now", "say"]);
    for (const tool of theirTools.filter((tool) => !loaded.includes(tool))) {
      expect(tool._meta).toBeUndefined();
    }
  });

  it("lets Varys's own runs pass the user's words on to an open session", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0", userSession: false });
    const list = (await handle(call(1, "tools/list"))) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((tool) => tool.name)).toContain("tell");
    expect(
      await handle(
        call(2, "tools/call", { name: "tell", arguments: { to: "app", text: "use port 3001" } }),
      ),
    ).toMatchObject({ result: { content: [{ text: "Told app." }] } });
    expect(calls).toEqual([["tell", { to: "app", text: "use port 3001" }]]);
    // A session the user opened talks to the others itself.
    const own = createMcpHandler({ client, version: "0" });
    const tools = (await own(call(3, "tools/list"))) as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map((tool) => tool.name)).not.toContain("tell");
  });

  it("gives the live picture of the moment, in every place or one", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0" });
    const list = (await handle(call(1, "tools/list"))) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((tool) => tool.name)).toContain("now");
    expect(await handle(call(2, "tools/call", { name: "now", arguments: {} }))).toMatchObject({
      result: { content: [{ text: expect.stringContaining("someone, since 21:40") }] },
    });
    await handle(call(3, "tools/call", { name: "now", arguments: { place: "garage" } }));
    // "Did anyone come by while I was out?" looks further back.
    await handle(call(4, "tools/call", { name: "now", arguments: { minutes: 45 } }));
    expect(
      await handle(call(5, "tools/call", { name: "now", arguments: { minutes: 90 } })),
    ).toMatchObject({
      result: { isError: true, content: [{ text: expect.stringContaining("minutes") }] },
    });
    expect(calls).toEqual([
      ["now", {}],
      ["now", { place: "garage" }],
      ["now", { minutes: 45 }],
    ]);
  });

  it("watches for a while and sends back the summary with each key frame", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0" });
    const result = (await handle(
      call(1, "tools/call", { name: "watch", arguments: { seconds: 180, place: "gym" } }),
    )) as { result: { content: unknown[] } };
    expect(result.result.content).toEqual([
      { type: "text", text: "Watched home for 3:00." },
      { type: "text", text: "Frame at 0:00 (21:40:00): nobody in view, still" },
      { type: "image", data: "/9g=", mimeType: "image/jpeg" },
      { type: "text", text: "Frame at 1:10 (21:41:10): someone in view, moving" },
      { type: "image", data: "/9k=", mimeType: "image/jpeg" },
    ]);
    expect(calls).toEqual([["observe", { seconds: 180, frames: 4, place: "gym" }]]);
    expect(
      await handle(call(2, "tools/call", { name: "watch", arguments: { seconds: 2 } })),
    ).toMatchObject({ result: { isError: true } });
  });

  it("keeps a watch short where the caller would give up waiting", async () => {
    const { client, calls } = fakeClient();
    const own = createMcpHandler({ client, version: "0", userSession: false });
    const result = (await own(
      call(1, "tools/call", { name: "watch", arguments: { seconds: 600, frames: 2 } }),
    )) as { result: { content: { text?: string }[] } };
    expect(result.result.content[0]?.text).toContain(
      "Watched 240 s, the longest a request Varys runs can wait.",
    );
    const codex = createMcpHandler({ client, version: "0" });
    await codex(call(2, "initialize", { clientInfo: { name: "codex-mcp-client" } }));
    const short = (await codex(
      call(3, "tools/call", { name: "watch", arguments: { seconds: 180 } }),
    )) as { result: { content: { text?: string }[] } };
    expect(short.result.content[0]?.text).toContain("run `varys watch 180s` in the shell");
    expect(calls).toEqual([
      ["observe", { seconds: 240, frames: 2 }],
      ["observe", { seconds: 55, frames: 4 }],
    ]);
  });

  it("watches as long as asked when the agent was given time for it", async () => {
    const { client, calls } = fakeClient();
    const codex = createMcpHandler({ client, version: "0", toolTimeoutSeconds: 660 });
    await codex(call(1, "initialize", { clientInfo: { name: "codex-mcp-client" } }));
    const full = (await codex(
      call(2, "tools/call", { name: "watch", arguments: { seconds: 600 } }),
    )) as { result: { content: { text?: string }[] } };
    expect(full.result.content[0]?.text).not.toContain("the longest");
    const tight = createMcpHandler({ client, version: "0", toolTimeoutSeconds: 120 });
    await tight(call(3, "initialize", { clientInfo: { name: "gemini-cli-mcp-client" } }));
    const short = (await tight(
      call(4, "tools/call", { name: "watch", arguments: { seconds: 300 } }),
    )) as { result: { content: { text?: string }[] } };
    expect(short.result.content[0]?.text).toContain("Watched 115 s, the longest");
    expect(calls).toEqual([
      ["observe", { seconds: 600, frames: 4 }],
      ["observe", { seconds: 115, frames: 4 }],
    ]);
  });

  it("waits for an event: Varys's own runs give a line to say, a session is told", async () => {
    const { client, calls } = fakeClient();
    const own = createMcpHandler({ client, version: "0", userSession: false });
    const tools = (await own(call(1, "tools/list"))) as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map((tool) => tool.name)).toContain("when");
    expect(
      await own(call(2, "tools/call", { name: "when", arguments: { event: "doorbell" } })),
    ).toMatchObject({ result: { isError: true } });
    expect(
      await own(
        call(3, "tools/call", {
          name: "when",
          arguments: { event: "doorbell", say: "Someone's at the door.", within_minutes: 60 },
        }),
      ),
    ).toMatchObject({
      result: { content: [{ text: expect.stringContaining("Waiting for doorbell") }] },
    });
    expect(calls).toEqual([
      ["when", { event: "doorbell", say: "Someone's at the door.", withinMs: 3_600_000 }],
    ]);

    calls.length = 0;
    const session = createMcpHandler({
      client,
      version: "0",
      inbox: true,
      newId: () => "s1",
      folder: "/work/app",
      harness: async () => undefined,
      heartbeatMs: 60_000,
    });
    await session(call(4, "initialize", { clientInfo: { name: "claude-code" } }));
    const answer = (await session(
      call(5, "tools/call", { name: "when", arguments: { event: "person_entered" } }),
    )) as { result: { content: { text: string }[] } };
    expect(answer.result.content[0]?.text).toContain("end your turn");
    expect(calls.find((each) => each[0] === "when")).toEqual([
      "when",
      { event: "person_entered", agent: { id: "s1", name: expect.any(String) }, by: "Claude" },
    ]);
    await session.close();
  });

  it("takes something to do then only from a run that has the user's own tools", async () => {
    const { client, calls } = fakeClient();
    const act = (id: number) =>
      call(id, "tools/call", {
        name: "when",
        arguments: { event: "doorbell", action: "Check the camera and tell me who it is." },
      });
    const narrow = createMcpHandler({ client, version: "0", userSession: false, userTools: false });
    expect(await narrow(act(1))).toMatchObject({ result: { isError: true } });
    expect(calls).toEqual([]);
    const spoken = createMcpHandler({ client, version: "0", userSession: false });
    expect(await spoken(act(2))).toMatchObject({
      result: { content: [{ text: expect.stringContaining("Waiting for doorbell") }] },
    });
    expect(calls).toEqual([
      ["when", { event: "doorbell", action: "Check the camera and tell me who it is." }],
    ]);
  });

  it("waits to see something described in words, named from its words", async () => {
    const { client, calls } = fakeClient();
    const own = createMcpHandler({ client, version: "0", userSession: false });
    const answer = (await own(
      call(1, "tools/call", {
        name: "when",
        arguments: { see: "a package by the front door", place: "hall", say: "It's here." },
      }),
    )) as { result: { content: { text: string }[] } };
    expect(calls).toEqual([
      [
        "when",
        {
          event: "seen_package_by_front_door",
          see: "a package by the front door",
          place: "hall",
          say: "It's here.",
        },
      ],
    ]);
    expect(answer.result.content[0]?.text).toContain("Waiting for seen_package_by_front_door");
    expect(answer.result.content[0]?.text).toContain("It looks once now too");
    expect(
      await own(call(2, "tools/call", { name: "when", arguments: { say: "Something." } })),
    ).toMatchObject({ result: { isError: true } });
  });

  it("doesn't promise a message to a session whose agent takes none, such as Gemini CLI", async () => {
    const { client, calls } = fakeClient();
    const session = createMcpHandler({
      client,
      version: "0",
      inbox: true,
      newId: () => "c1",
      folder: "/work/app",
      harness: async () => ({ pid: 7, agent: "gemini-cli" }),
      heartbeatMs: 60_000,
    });
    await session(call(1, "initialize", { clientInfo: { name: "gemini-cli-mcp-client" } }));
    // Without a line to say, nothing at all would follow.
    const bare = (await session(
      call(2, "tools/call", { name: "when", arguments: { event: "person_entered" } }),
    )) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(bare.result.isError).toBe(true);
    expect(calls.find((each) => each[0] === "when")).toBeUndefined();
    const said = (await session(
      call(3, "tools/call", {
        name: "when",
        arguments: { event: "person_entered", say: "Alex is back." },
      }),
    )) as { result: { content: { text: string }[] } };
    expect(said.result.content[0]?.text).not.toContain("end your turn");
    expect(calls.find((each) => each[0] === "when")).toEqual([
      "when",
      { event: "person_entered", say: "Alex is back.", by: "Gemini" },
    ]);
    await session.close();
  });

  it("stops waiting when asked, or says what Varys does wait for", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0", userSession: false });
    const stopped = (await handle(
      call(1, "tools/call", { name: "when", arguments: { event: "doorbell", cancel: true } }),
    )) as { result: { content: { text: string }[] } };
    expect(stopped.result.content[0]?.text).toBe(
      `Stopped waiting for doorbell; Varys won't say "Someone's at the door."`,
    );
    const none = (await handle(
      call(2, "tools/call", { name: "when", arguments: { event: "knock", cancel: true } }),
    )) as { result: { content: { text: string }[] } };
    expect(none.result.content[0]?.text).toBe(
      "Varys wasn't waiting for knock. It waits for: person_entered.",
    );
    expect(calls).toEqual([
      ["cancelWhen", "doorbell"],
      ["cancelWhen", "knock"],
    ]);
  });

  it("lets Varys's own runs hand a request to a project", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0", userSession: false });
    const list = (await handle(call(1, "tools/list"))) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((tool) => tool.name)).toContain("handoff");
    expect(
      await handle(
        call(2, "tools/call", {
          name: "handoff",
          arguments: { project: "website", request: "check the PR", name: " check the PR " },
        }),
      ),
    ).toMatchObject({ result: { content: [{ text: "Started in website." }] } });
    expect(calls).toEqual([
      ["handOff", { project: "website", request: "check the PR", name: "check the PR" }],
    ]);
  });

  it("lets Varys's own runs open a new chat for a job only computer use can do", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0", userSession: false });
    const list = (await handle(call(1, "tools/list"))) as {
      result: { tools: { name: string; inputSchema: { required: string[] } }[] };
    };
    const tool = list.result.tools.find((each) => each.name === "open_chat");
    expect(tool?.inputSchema.required).toEqual(["request"]);
    expect(
      await handle(
        call(2, "tools/call", {
          name: "open_chat",
          arguments: { request: " Read the address the location app shows for my sister. " },
        }),
      ),
    ).toMatchObject({
      result: { content: [{ text: "Opened a new chat in the user's Claude app." }] },
    });
    expect(calls).toEqual([
      ["openChat", { request: "Read the address the location app shows for my sister." }],
    ]);
  });

  it("does moves on the screen as steps in one call, and names a step that does two things", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0", userSession: true });
    expect(
      await handle(
        call(1, "tools/call", {
          name: "screen",
          arguments: { steps: [{ app: "Safari" }, { scroll: "down", pages: 2 }] },
        }),
      ),
    ).toMatchObject({
      result: { content: [{ text: 'Scrolled down a page.\nNow: Safari, window "News".' }] },
    });
    expect(calls).toEqual([
      ["screen", { steps: [{ app: "Safari" }, { scroll: "down", pages: 2 }] }],
    ]);
    expect(
      await handle(
        call(2, "tools/call", {
          name: "screen",
          arguments: { steps: [{ press: "Send", keys: "return" }] },
        }),
      ),
    ).toMatchObject({
      result: {
        isError: true,
        content: [
          { text: expect.stringMatching(/^Invalid arguments: steps\.0: each step does one thing/) },
        ],
      },
    });
  });

  it("keeps handing on and opening chats to Varys's own runs", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0", userSession: true });
    const list = (await handle(call(1, "tools/list"))) as {
      result: { tools: { name: string }[] };
    };
    const names = list.result.tools.map((tool) => tool.name);
    for (const own of ["handoff", "tell", "open_chat"]) expect(names).not.toContain(own);
    expect(
      await handle(
        call(2, "tools/call", { name: "open_chat", arguments: { request: "click through it" } }),
      ),
    ).toMatchObject({ result: { isError: true } });
    expect(calls).toEqual([]);
  });

  it("asks for a name for the chat a request is handed to", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0", userSession: false });
    const list = (await handle(call(1, "tools/list"))) as {
      result: { tools: { name: string; inputSchema: { required: string[] } }[] };
    };
    const handoff = list.result.tools.find((tool) => tool.name === "handoff");
    expect(handoff?.inputSchema.required).toEqual(["project", "request", "name"]);
    expect(
      await handle(
        call(2, "tools/call", {
          name: "handoff",
          arguments: { project: "website", request: "The user said: could you check the PR" },
        }),
      ),
    ).toMatchObject({ result: { isError: true } });
    expect(calls).toEqual([]);
  });

  it("lists say, look, now, use, screen, watch, ask, learn, checkin, emit and when", async () => {
    const handle = createMcpHandler({ client: fakeClient().client, version: "0" });
    const response = (await handle(call(1, "tools/list"))) as {
      result: { tools: { name: string }[] };
    };
    expect(response.result.tools.map((tool) => tool.name)).toEqual([
      "say",
      "look",
      "now",
      "use",
      "screen",
      "watch",
      "ask",
      "learn",
      "checkin",
      "emit",
      "when",
    ]);
  });

  it("learns the user's voice or face when asked, in Varys's words or the agent's", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0", userSession: false });
    const tools = (await handle(call(1, "tools/list"))) as {
      result: { tools: { name: string }[] };
    };
    // Varys's own runs, which hear "learn my voice", have it too.
    expect(tools.result.tools.map((tool) => tool.name)).toContain("learn");
    const learned = (await handle(
      call(2, "tools/call", { name: "learn", arguments: { what: "voice" } }),
    )) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(learned.result.isError).toBeUndefined();
    expect(learned.result.content[0]?.text).toMatch(/^Learned the user's voice from 3 samples/);
    const missed = (await handle(
      call(3, "tools/call", {
        name: "learn",
        arguments: { what: "face", say: "Mira a la cámara.", place: "desk" },
      }),
    )) as { result: { content: { text: string }[] } };
    expect(missed.result.content[0]?.text).toBe(
      "Didn't learn your face: it saw 1 of 5 clear looks in 30 seconds. Face the camera, head on. (Varys's words to the user; say it in a few words.)",
    );
    expect(calls).toEqual([
      [
        "learn",
        {
          what: "voice",
          say: "Talk to me for about ten seconds, about anything, until you hear the tone.",
        },
      ],
      ["learn", { what: "face", say: "Mira a la cámara.", place: "desk" }],
    ]);
    expect(
      await handle(call(4, "tools/call", { name: "learn", arguments: { what: "cat" } })),
    ).toMatchObject({ result: { isError: true } });
  });

  it("learns the face of someone the user names, in Varys's words to them", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0", userSession: false });
    await handle(
      call(1, "tools/call", { name: "learn", arguments: { what: "face", name: "Anna" } }),
    );
    expect(calls).toEqual([
      [
        "learn",
        {
          what: "face",
          name: "Anna",
          say: "Anna, look at the camera for a few seconds, until you hear the tone.",
        },
      ],
    ]);
    expect(
      await handle(
        call(2, "tools/call", {
          name: "learn",
          arguments: { what: "face", name: "anna_arrived; ls" },
        }),
      ),
    ).toMatchObject({ result: { isError: true } });
  });

  it("calls the tools through the control client", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0" });

    expect(
      await handle(
        call(1, "tools/call", { name: "say", arguments: { text: "Hi", device: "desk" } }),
      ),
    ).toMatchObject({ result: { content: [{ type: "text", text: "Said it." }] } });
    expect(await handle(call(2, "tools/call", { name: "look", arguments: {} }))).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { content: [{ type: "image", data: "/9g=", mimeType: "image/jpeg" }] },
    });
    expect(
      await handle(call(3, "tools/call", { name: "ask", arguments: { question: "Which one?" } })),
    ).toMatchObject({ result: { content: [{ type: "text", text: "the blue one" }] } });

    expect(calls).toEqual([
      ["say", { text: "Hi", deviceId: "desk" }],
      ["look", {}],
      ["ask", { question: "Which one?", timeoutMs: 30_000 }],
    ]);
  });

  it("looks sharp, or at the picture from when the user spoke, and says which", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0" });
    expect(
      await handle(call(1, "tools/call", { name: "look", arguments: { spoke: true } })),
    ).toMatchObject({
      result: {
        content: [
          { type: "text", text: "The camera's picture from when the user last spoke, 4 s ago." },
          { type: "image", data: "/9g=" },
        ],
      },
    });
    await handle(
      call(2, "tools/call", { name: "look", arguments: { sharp: true, device: "hall" } }),
    );
    expect(calls).toEqual([
      ["look", { spoke: true }],
      ["look", { deviceId: "hall", sharp: true }],
    ]);
  });

  it("takes a full-quality photo, saved as a file, when asked for one", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0" });

    expect(
      await handle(
        call(1, "tools/call", { name: "look", arguments: { photo: true, device: "phone" } }),
      ),
    ).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          {
            type: "text",
            text: "Saved the photo (4032×3024) at /home/me/Pictures/Varys/2026-11-12_19-57-16.jpg. The picture below is a smaller copy; read the file for fine detail.",
          },
          { type: "image", data: "/9k=", mimeType: "image/jpeg" },
        ],
      },
    });
    expect(calls).toEqual([["photo", { deviceId: "phone" }]]);
  });

  it("says when a camera gave its live frame instead of a photo", async () => {
    const { client } = fakeClient();
    client.photo = async () => ({
      path: "/home/me/Pictures/Varys/2026-11-12_19-57-16.jpg",
      width: 640,
      height: 360,
      preview: "/9k=",
      instead: "This camera only sends small live frames, so this is its live picture.",
    });
    const handle = createMcpHandler({ client, version: "0" });
    expect(
      await handle(call(1, "tools/call", { name: "look", arguments: { photo: true } })),
    ).toMatchObject({
      result: {
        content: [
          {
            text: "This camera only sends small live frames, so this is its live picture. Saved the photo (640×360) at /home/me/Pictures/Varys/2026-11-12_19-57-16.jpg. The picture below is a smaller copy; read the file for fine detail.",
          },
          { type: "image" },
        ],
      },
    });
  });

  it("says what to do when Varys isn't running", async () => {
    const { client } = fakeClient();
    client.say = async () => {
      throw new NotRunningError();
    };
    const handle = createMcpHandler({ client, version: "0" });
    const result = (await handle(
      call(1, "tools/call", { name: "say", arguments: { text: "Hi" } }),
    )) as { result: { isError: boolean; content: { text: string }[] } };
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0]?.text).toContain("Tell the user in your reply");
    expect(result.result.content[0]?.text).toContain("varys start");
  });

  it("reports tool problems as tool errors", async () => {
    const handle = createMcpHandler({ client: fakeClient(true).client, version: "0" });
    expect(
      await handle(call(1, "tools/call", { name: "say", arguments: { text: "Hi" } })),
    ).toMatchObject({ result: { isError: true, content: [{ text: "Varys isn't running." }] } });
    expect(await handle(call(2, "tools/call", { name: "say", arguments: {} }))).toMatchObject({
      result: { isError: true },
    });
    expect(
      await handle(
        call(3, "tools/call", { name: "ask", arguments: { question: "?", timeout_seconds: 600 } }),
      ),
    ).toMatchObject({ result: { isError: true } });
    // A tool it doesn't have is a protocol error, as MCP says.
    expect(await handle(call(4, "tools/call", { name: "fly" }))).toEqual({
      jsonrpc: "2.0",
      id: 4,
      error: { code: -32602, message: "Unknown tool: fly" },
    });
  });

  it("answers pings, ignores notifications and rejects unknown methods", async () => {
    const handle = createMcpHandler({ client: fakeClient().client, version: "0" });
    expect(await handle(call(1, "ping"))).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(await handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
    expect(await handle(call(2, "resources/list"))).toMatchObject({ error: { code: -32601 } });
    expect(await handle({ hello: "world" })).toMatchObject({ error: { code: -32600 } });
  });
});

describe("askerName", () => {
  it("names the agent from its MCP client's name", () => {
    expect(askerName("claude-code")).toBe("Claude");
    expect(askerName("Claude")).toBe("Claude");
    expect(askerName("codex-mcp-client")).toBe("Codex");
    expect(askerName("some-other-client")).toBeUndefined();
    expect(askerName(undefined)).toBeUndefined();
  });
});

describe("serveMcp", () => {
  it("speaks newline-delimited JSON-RPC on stdio", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));

    const serving = serveMcp({ client: fakeClient().client, version: "0" }, input, output);
    input.write(`${JSON.stringify(call(1, "initialize", { protocolVersion: "2025-06-18" }))}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    input.write("not json\n");
    input.end(`${JSON.stringify(call(2, "tools/list"))}\n`);
    await serving;

    const responses = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(responses.map((response) => response.id).sort()).toEqual([1, 2, null].sort());
    expect(responses.find((response) => response.id === null).error.code).toBe(-32700);
  });

  it("writes a call's progress before its answer", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
    const serving = serveMcp({ client: fakeClient().client, version: "0" }, input, output);
    const ask = call(1, "tools/call", {
      name: "ask",
      arguments: { question: "Merge it?" },
      _meta: { progressToken: 7 },
    });
    input.end(`${JSON.stringify(ask)}\n`);
    await serving;
    const lines = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.map((line) => line.method ?? line.id)).toEqual(["notifications/progress", 1]);
    expect(lines[0].params.progressToken).toBe(7);
  });
});

describe("cancelling a call", () => {
  /** A client whose question waits until it is stopped, and records that it was. */
  function waitingClient() {
    const stopped: string[] = [];
    const client = {
      ask(_request: unknown, signal?: AbortSignal) {
        return new Promise<string>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            stopped.push("ask");
            reject(new ControlError("Stopped."));
          });
        });
      },
      observe(_request: unknown, signal?: AbortSignal) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            stopped.push("watch");
            reject(new ControlError("Stopped."));
          });
        });
      },
    } as unknown as ControlClient;
    return { client, stopped };
  }

  it("stops asking out loud when the agent cancels, and sends no answer", async () => {
    const { client, stopped } = waitingClient();
    const handle = createMcpHandler({ client, version: "0" });
    const asking = handle(
      call(7, "tools/call", { name: "ask", arguments: { question: "Which?" } }),
    );
    await handle({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 7, reason: "User pressed Esc" },
    });
    expect(await asking).toBeUndefined();
    expect(stopped).toEqual(["ask"]);
  });

  it("leaves other calls alone when one is cancelled", async () => {
    const { client, stopped } = waitingClient();
    const handle = createMcpHandler({ client, version: "0" });
    const watching = handle(call(1, "tools/call", { name: "watch", arguments: { seconds: 60 } }));
    const asking = handle(
      call(2, "tools/call", { name: "ask", arguments: { question: "Which?" } }),
    );
    await handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
    expect(await asking).toBeUndefined();
    expect(stopped).toEqual(["ask"]);
    await handle.close();
    expect(await watching).toBeUndefined();
    expect(stopped).toEqual(["ask", "watch"]);
  });

  it("stops what is still running when the agent goes away", async () => {
    const { client, stopped } = waitingClient();
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
    const serving = serveMcp({ client, version: "0" }, input, output);
    input.end(
      `${JSON.stringify(call(1, "tools/call", { name: "ask", arguments: { question: "Which?" } }))}\n`,
    );
    await serving;
    expect(stopped).toEqual(["ask"]);
    expect(chunks.join("")).toBe("");
  });
});

describe("the stdio connection", () => {
  async function serve(lines: string[], client = fakeClient().client) {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
    const serving = serveMcp({ client, version: "0" }, input, output);
    input.end(lines.map((line) => `${line}\n`).join(""));
    await serving;
    return chunks
      .join("")
      .trim()
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line));
  }

  it("answers a batch with a batch, and a batch of notifications with nothing", async () => {
    const replies = await serve([
      JSON.stringify([call(1, "ping"), { jsonrpc: "2.0", method: "notifications/initialized" }]),
      JSON.stringify([{ jsonrpc: "2.0", method: "notifications/initialized" }]),
      "[]",
    ]);
    expect(replies).toEqual([
      [{ jsonrpc: "2.0", id: 1, result: {} }],
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } },
    ]);
  });

  it("answers a broken request under its own id when it has one", async () => {
    const replies = await serve([JSON.stringify({ jsonrpc: "1.0", id: 9, method: "ping" })]);
    expect(replies).toEqual([
      { jsonrpc: "2.0", id: 9, error: { code: -32600, message: "Invalid request" } },
    ]);
  });

  it("stops quietly when the agent closes its end", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const serving = serveMcp({ client: fakeClient().client, version: "0" }, input, output);
    output.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    input.write(`${JSON.stringify(call(1, "ping"))}\n`);
    await expect(serving).resolves.toBeUndefined();
  });

  it("checks a session out even when it closes while still checking in", async () => {
    const { client, calls } = fakeClient();
    let arrive: (() => void) | undefined;
    client.checkIn = (request) =>
      new Promise((resolve) => {
        arrive = () => {
          calls.push(["checkIn", request]);
          resolve(request.agent.name);
        };
      });
    const handle = createMcpHandler({
      client,
      version: "0",
      inbox: true,
      newId: () => "g1",
      folder: "/work/app",
      harness: async () => undefined,
      heartbeatMs: 60_000,
    });
    await handle(call(1, "initialize", { clientInfo: { name: "claude-code" } }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const closing = handle.close();
    arrive?.();
    await closing;
    expect(calls.map(([kind]) => kind)).toEqual(["checkIn", "checkOut"]);
  });
});

describe("progress on long calls", () => {
  const withToken = (id: number, name: string, args: Record<string, unknown>) =>
    call(id, "tools/call", { name, arguments: args, _meta: { progressToken: `t${id}` } });

  function progressClient() {
    const { client } = fakeClient();
    return {
      ...client,
      async observe() {
        await new Promise((resolve) => setTimeout(resolve, 70));
        return { text: "Watched home for 0:10.", frames: [] };
      },
      async learn(
        request: { what: "voice" | "face" },
        onUpdate?: (update: {
          what: "voice" | "face";
          samples: number;
          needed: number;
          started: boolean;
          note?: string;
        }) => void,
      ) {
        onUpdate?.({ what: request.what, samples: 0, needed: 3, started: false });
        onUpdate?.({ what: request.what, samples: 0, needed: 3, started: true });
        onUpdate?.({
          what: request.what,
          samples: 2,
          needed: 3,
          started: true,
          note: "Got 2 of 3.",
        });
        return {
          what: request.what,
          learned: true,
          samples: 3,
          needed: 3,
          text: "Varys knows your voice now.",
        };
      },
    } as ControlClient;
  }

  type Note = {
    method: string;
    params: { progressToken: string; progress: number; total?: number; message: string };
  };

  it("tells the agent how far a watch has got, when it asked for progress", async () => {
    const notes: Note[] = [];
    const handle = createMcpHandler({
      client: progressClient(),
      version: "0",
      progressEveryMs: 20,
      notify: (message) => notes.push(message as Note),
    });
    await handle(withToken(1, "watch", { seconds: 10 }));
    expect(notes.length).toBeGreaterThanOrEqual(2);
    expect(notes[0]).toEqual({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: "t1", progress: 0, total: 10, message: "Watching: 0 of 10 s" },
    });
    for (const note of notes) {
      expect(note.method).toBe("notifications/progress");
      expect(note.params.progressToken).toBe("t1");
    }
    const steps = notes.map((note) => note.params.progress);
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
    expect(new Set(steps).size).toBe(steps.length);
    // Nothing comes after the answer.
    const after = notes.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(notes).toHaveLength(after);
  });

  it("passes on what learning says as it goes, always counting up", async () => {
    const notes: Note[] = [];
    const handle = createMcpHandler({
      client: progressClient(),
      version: "0",
      notify: (message) => notes.push(message as Note),
    });
    await handle(withToken(2, "learn", { what: "voice" }));
    expect(notes.map((note) => [note.params.progress, note.params.message])).toEqual([
      [0, "Getting ready to learn the user's voice"],
      [1, "Listening to the user's voice: 0 of 3 samples"],
      [2, "Got 2 of 3."],
    ]);
    expect(notes.every((note) => note.params.total === 3)).toBe(true);
  });

  it("says an ask waits for a spoken answer, and sends nothing without a progress token", async () => {
    const notes: Note[] = [];
    const handle = createMcpHandler({
      client: progressClient(),
      version: "0",
      notify: (message) => notes.push(message as Note),
    });
    await handle(withToken(3, "ask", { question: "Merge it?", timeout_seconds: 20 }));
    expect(notes.map((note) => note.params.message)).toEqual([
      "Asked out loud; waiting up to 20 s for the spoken answer",
    ]);
    await handle(call(4, "tools/call", { name: "watch", arguments: { seconds: 10 } }));
    await handle(call(5, "tools/call", { name: "learn", arguments: { what: "face" } }));
    expect(notes).toHaveLength(1);
  });
});
