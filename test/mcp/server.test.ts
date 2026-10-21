import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { type ControlClient, ControlError } from "../../src/cli/control-client.js";
import {
  createMcpHandler,
  describeToolUse,
  parseApproval,
  serveMcp,
} from "../../src/mcp/server.js";

function fakeClient(fail = false) {
  const calls: unknown[][] = [];
  const client: ControlClient = {
    async say(request) {
      calls.push(["say", request]);
      if (fail) {
        throw new ControlError("Varys isn't running.");
      }
    },
    async look(request) {
      calls.push(["look", request]);
      return new Uint8Array([0xff, 0xd8]);
    },
    async ask(request) {
      calls.push(["ask", request]);
      return "the blue one";
    },
    async notify() {},
    async emit(request) {
      calls.push(["emit", request]);
    },
    async reset() {},
    async inbox() {
      return [];
    },
    async tell(request) {
      calls.push(["tell", request]);
      return { name: "Claude in app", delivered: true };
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

  it("asks out loud before a tool runs and allows it on a yes", async () => {
    const { client, calls } = fakeClient();
    const answers = ["Uh, yes, allow it.", "no", "", "hmm", "Yeah, no.", "cough", "No problem."];
    client.ask = async (request) => {
      calls.push(["ask", request]);
      return answers.shift() ?? "";
    };
    const handle = createMcpHandler({ client, version: "0" });
    await handle(call(1, "initialize", { clientInfo: { name: "claude-code" } }));
    const approve = async (id: number) => {
      const response = (await handle(
        call(id, "tools/call", {
          name: "approve",
          arguments: { tool_name: "Bash", input: { command: "gh pr list" }, tool_use_id: "t1" },
        }),
      )) as { result: { content: { text: string }[] } };
      return JSON.parse(response.result.content[0]?.text ?? "{}");
    };
    expect(await approve(2)).toEqual({
      behavior: "allow",
      updatedInput: { command: "gh pr list" },
    });
    expect(calls[0]).toEqual([
      "ask",
      { question: "Claude wants to run gh pr list. Allow?", timeoutMs: 30_000, exact: true },
    ]);
    expect(await approve(3)).toMatchObject({ behavior: "deny" });
    // Unclear twice: asked again, then denied.
    expect(await approve(4)).toMatchObject({ behavior: "deny" });
    expect(calls[3]).toMatchObject([
      "ask",
      { question: "Just to check: should Claude run gh pr list? Yes or no?" },
    ]);
    expect(await approve(5)).toMatchObject({ behavior: "deny" });
    // Unclear, then a yes on the second try.
    expect(await approve(6)).toMatchObject({ behavior: "allow" });
  });

  it("reads spoken approvals", () => {
    expect(parseApproval("Uh, yes.")).toBe("allow");
    expect(parseApproval("Allow.")).toBe("allow");
    expect(parseApproval("No problem, go ahead.")).toBe("allow");
    expect(parseApproval("Okay, don't.")).toBe("deny");
    expect(parseApproval("No.")).toBe("deny");
    expect(parseApproval("")).toBe("unclear");
    expect(parseApproval("What?")).toBe("unclear");
  });

  it("takes the user's messages and permission prompts as a Claude Code channel", async () => {
    const { client, calls } = fakeClient();
    const inbox = [["the zap is still there"]];
    client.inbox = async (request, signal) => {
      calls.push(["inbox", request]);
      const next = inbox.shift();
      if (next !== undefined) return next;
      // Wait until the session ends.
      await new Promise((resolve) => signal?.addEventListener("abort", resolve));
      return [];
    };
    client.ask = async (request) => {
      calls.push(["ask", request]);
      return "yes";
    };
    const handle = createMcpHandler({
      client,
      version: "0",
      inbox: true,
      folder: "/home/alex/my-app",
      newId: () => "a1",
      harness: async () => ({ pid: 99, channel: true }),
    });
    const sent: unknown[] = [];
    handle.onNotify((message) => sent.push(message));
    const init = (await handle(call(1, "initialize", { clientInfo: { name: "claude-code" } }))) as {
      result: { capabilities: unknown; instructions: string };
    };
    expect(init.result.capabilities).toEqual({
      tools: {},
      experimental: { "claude/channel": {}, "claude/channel/permission": {} },
    });
    expect(init.result.instructions).toContain('<channel source="varys">');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toContainEqual([
      "checkIn",
      {
        agent: { id: "a1", name: "Claude in my-app" },
        folder: "/home/alex/my-app",
        canReceive: true,
        harnessPid: 99,
      },
    ]);
    expect(calls).toContainEqual([
      "inbox",
      { agent: { id: "a1", name: "Claude in my-app" }, waitMs: 25_000 },
    ]);
    expect(sent).toContainEqual({
      jsonrpc: "2.0",
      method: "notifications/claude/channel",
      params: { content: "the zap is still there", meta: { from: "voice" } },
    });

    await handle({
      jsonrpc: "2.0",
      method: "notifications/claude/channel/permission_request",
      params: {
        request_id: "abcde",
        tool_name: "Bash",
        description: "List files",
        input_preview: '{"command":"ls"}',
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toContainEqual([
      "ask",
      { question: "Claude in my-app wants to run ls. Allow?", timeoutMs: 30_000, exact: true },
    ]);
    expect(sent).toContainEqual({
      jsonrpc: "2.0",
      method: "notifications/claude/channel/permission",
      params: { request_id: "abcde", behavior: "allow" },
    });

    // Says and asks carry the session, so "the same agent" can find it.
    await handle(call(2, "tools/call", { name: "say", arguments: { text: "Done." } }));
    expect(calls).toContainEqual([
      "say",
      { text: "Done.", agent: { id: "a1", name: "Claude in my-app" } },
    ]);
    await handle.close();
    expect(calls.at(-1)).toEqual(["checkOut", { id: "a1" }]);
  });

  it("lists a session without the channel, which can rename itself", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({
      client,
      version: "0",
      inbox: true,
      folder: "/home/alex/site",
      newId: () => "a2",
      harness: async () => ({ pid: 7, channel: false }),
      heartbeatMs: 5,
    });
    await handle(call(1, "initialize", { clientInfo: { name: "codex-mcp-client" } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const beats = calls.filter(([kind]) => kind === "checkIn");
    // It keeps checking in, and never waits for messages it can't get.
    expect(beats.length).toBeGreaterThan(1);
    expect(beats[0]?.[1]).toMatchObject({ agent: { name: "Codex in site" }, canReceive: false });
    expect(calls.some(([kind]) => kind === "inbox")).toBe(false);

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
        agent: { id: "a2", name: "Codex in site" },
        folder: "/home/alex/site",
        canReceive: false,
        harnessPid: 7,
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
      harness: async () => ({ pid: 7, channel: false }),
      heartbeatMs: 5,
    });
    await handle(call(1, "initialize", { clientInfo: { name: "claude-code" } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const beats = calls.filter(([kind]) => kind === "checkIn");
    expect(beats.length).toBeGreaterThan(1);
    for (const [, request] of beats) {
      expect(request).toMatchObject({ agent: { name: "Claude in site" } });
    }
    await handle(call(2, "tools/call", { name: "say", arguments: { text: "Hi." } }));
    expect(calls).toContainEqual([
      "say",
      { text: "Hi.", agent: { id: "a3", name: "Claude in site, fix the zap" } },
    ]);
    await handle.close();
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

  it("says when the agent named can't take messages", async () => {
    const { client } = fakeClient();
    client.tell = async () => ({ name: "Codex in site", delivered: false });
    const handle = createMcpHandler({ client, version: "0" });
    const response = (await handle(
      call(1, "tools/call", { name: "tell_agent", arguments: { text: "hi", agent: "site" } }),
    )) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(response.result).toMatchObject({ isError: true });
    expect(response.result.content[0]?.text).toContain("can't take messages");
  });

  it("passes a message to another agent session", async () => {
    const { client, calls } = fakeClient();
    const handle = createMcpHandler({ client, version: "0" });
    const response = (await handle(
      call(1, "tools/call", { name: "tell_agent", arguments: { text: "the zap is back" } }),
    )) as { result: { content: { text: string }[] } };
    expect(response.result.content[0]?.text).toBe("Passed to Claude in app.");
    expect(calls).toEqual([["tell", { text: "the zap is back" }]]);
  });

  it("describes tool use in words", () => {
    expect(describeToolUse("mcp__claude_ai_Gmail__search_threads", {})).toBe(
      "use Gmail search threads",
    );
    expect(describeToolUse("mcp__varys__look", {})).toBe("use varys look");
    expect(
      describeToolUse("mcp__claude_ai_Gmail__send_message", {
        to: "sam@example.com",
        subject: "Lunch",
        body: "…",
      }),
    ).toBe("use Gmail send message, to sam@example.com, subject Lunch");
    expect(describeToolUse("Read", { file_path: "notes.md" })).toBe("read notes.md");
    // Claude Code's own description of a command reads better than the command.
    expect(
      describeToolUse("Bash", {
        command: "mkdir -p ~/Pictures/Varys && cp /tmp/a.jpg ~/Pictures/Varys/",
        description: "Copy the photo to Pictures/Varys.",
      }),
    ).toBe("copy the photo to Pictures/Varys");
    expect(
      describeToolUse("Bash", {
        command: 'cp "/Users/example/.claude/projects/x/frames/photo.jpg" /Users/example/Pictures',
      }),
    ).toBe('run cp "frames/photo.jpg" ~/Pictures');
    expect(describeToolUse("Task", {})).toBe("use Task");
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
    const handle = createMcpHandler({ client, version: "0", canEmit: false });
    const list = (await handle(call(1, "tools/list"))) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((tool) => tool.name)).not.toContain("emit");
    expect(
      await handle(call(2, "tools/call", { name: "emit", arguments: { event: "again" } })),
    ).toMatchObject({ result: { isError: true } });
    expect(calls).toEqual([]);
  });

  it("lists say, look, ask, tell_agent, checkin, emit and approve", async () => {
    const handle = createMcpHandler({ client: fakeClient().client, version: "0" });
    const response = (await handle(call(1, "tools/list"))) as {
      result: { tools: { name: string }[] };
    };
    expect(response.result.tools.map((tool) => tool.name)).toEqual([
      "say",
      "look",
      "ask",
      "tell_agent",
      "checkin",
      "emit",
      "approve",
    ]);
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
    expect(await handle(call(4, "tools/call", { name: "fly" }))).toMatchObject({
      result: { isError: true, content: [{ text: "Unknown tool: fly" }] },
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
});
