import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inboxMessage, sendToInbox } from "../../src/agents/session-inbox.js";
import {
  type ApprovalRequest,
  type Approve,
  type Bridge,
  createBridge,
  inboxWords,
  inClaudeToolTerms,
  type OpenCodeClient,
  permissionResponse,
  type Report,
  startContext,
} from "../../src/opencode/bridge.js";

const varysAnswer = JSON.stringify({
  hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Varys is running." },
});

/** An OpenCode session with one exchange, and a record of what the bridge asked of it. */
function fakeClient(sessions: Record<string, { directory: string; parentID?: string }> = {}) {
  const prompts: unknown[] = [];
  const replies: unknown[] = [];
  const client: OpenCodeClient = {
    session: {
      get: async ({ path }) => ({ data: sessions[path.id] }),
      messages: async () => ({
        data: [
          {
            info: { role: "user", agent: "build", model: { providerID: "p", modelID: "m" } },
            parts: [{ type: "text", text: "fix the jump" }],
          },
          {
            info: { role: "assistant" },
            parts: [
              { type: "text", text: "Fixed the jump.", synthetic: false },
              { type: "tool" },
              { type: "text", text: "(added by OpenCode)", synthetic: true },
            ],
          },
        ],
      }),
      promptAsync: async (options) => {
        prompts.push(options);
        return {};
      },
    },
    postSessionIdPermissionsPermissionId: async (options) => {
      replies.push(options);
      return {};
    },
  };
  return { client, prompts, replies };
}

/** Node listens on a socket file only on macOS and Linux: Windows has named pipes instead. */
const namedPipesOnly = "Windows has named pipes, not socket files";

describe("Varys's OpenCode bridge", () => {
  let folder: string;
  let reports: { report: Report; inbox: string | undefined }[];
  let bridge: Bridge | undefined;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-oc-"));
    reports = [];
  });

  afterEach(async () => {
    await bridge?.dispose();
    await rm(folder, { recursive: true, force: true });
  });

  const start = (
    client: OpenCodeClient,
    { inbox = true, approve }: { inbox?: boolean; approve?: Approve } = {},
  ) => {
    const inboxFolder = inbox ? join(folder, "inbox") : undefined;
    bridge = createBridge({
      client,
      directory: "/work/app",
      inboxFolder,
      notify: async (report, inbox) => {
        reports.push({ report, inbox });
        return report.hook_event_name === "SessionStart" ? varysAnswer : "{}";
      },
      ...(approve === undefined ? {} : { approve }),
    });
    return bridge;
  };

  it("reports a session's start, prompt, finished turn and end in Claude Code's words", async (context) => {
    context.skip(process.platform === "win32", namedPipesOnly);
    const { client } = fakeClient();
    const bridge = start(client);
    await bridge.event({
      event: {
        type: "session.created",
        properties: { info: { id: "s1", directory: "/work/game" } },
      },
    });
    await bridge.chatMessage(
      { sessionID: "s1" },
      { parts: [{ type: "text", text: "fix the jump" }] },
    );
    await bridge.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } });
    await bridge.event({ event: { type: "session.deleted", properties: { info: { id: "s1" } } } });
    const inbox = join(folder, "inbox", "opencode-s1.sock");
    expect(reports).toEqual([
      { report: { hook_event_name: "SessionStart", session_id: "s1", cwd: "/work/game" }, inbox },
      {
        report: {
          hook_event_name: "UserPromptSubmit",
          session_id: "s1",
          cwd: "/work/game",
          prompt: "fix the jump",
        },
        inbox,
      },
      {
        report: {
          hook_event_name: "Stop",
          session_id: "s1",
          cwd: "/work/game",
          last_assistant_message: "Fixed the jump.",
        },
        inbox,
      },
      {
        report: { hook_event_name: "SessionEnd", session_id: "s1", cwd: "/work/game" },
        inbox: undefined,
      },
    ]);
    // The inbox goes with the session.
    await expect(stat(inbox)).rejects.toThrow();
  });

  it("passes words from the inbox to the session, with the agent and model it last used", async (context) => {
    context.skip(process.platform === "win32", namedPipesOnly);
    const { client, prompts } = fakeClient();
    const bridge = start(client);
    await bridge.event({
      event: {
        type: "session.created",
        properties: { info: { id: "s2", directory: "/work/app" } },
      },
    });
    const inbox = reports[0]?.inbox as string;
    expect(await sendToInbox(inbox, inboxMessage("what's left to do?"))).toEqual({ sent: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(prompts).toEqual([
      {
        path: { id: "s2" },
        body: {
          parts: [{ type: "text", text: inboxMessage("what's left to do?") }],
          agent: "build",
          model: { providerID: "p", modelID: "m" },
        },
      },
    ]);
  });

  it("opens no inbox for a session whose id isn't a plain name", async () => {
    const { client } = fakeClient();
    const bridge = start(client);
    await writeFile(join(folder, "keep.sock"), "kept");
    await bridge.event({
      event: {
        type: "session.created",
        properties: { info: { id: "x/../../keep", directory: "/work/app" } },
      },
    });
    await bridge.event({
      event: { type: "session.deleted", properties: { info: { id: "x/../../keep" } } },
    });
    expect(reports.map(({ inbox }) => inbox)).toEqual([undefined, undefined]);
    expect(await readFile(join(folder, "keep.sock"), "utf8")).toBe("kept");
  });

  it("tells the session what Varys said at its start, in its system prompt", async () => {
    const { client } = fakeClient();
    const bridge = start(client);
    await bridge.event({
      event: { type: "session.created", properties: { info: { id: "s3", directory: "/w" } } },
    });
    const output = { system: ["You are OpenCode."] };
    await bridge.system({ sessionID: "s3" }, output);
    expect(output.system).toEqual(["You are OpenCode.", "Varys is running."]);
  });

  it("finds a session it first hears of later, and leaves subagents' sessions alone", async () => {
    const { client } = fakeClient({
      old: { directory: "/work/old" },
      sub: { directory: "/w", parentID: "old" },
    });
    const bridge = start(client, { inbox: false });
    await bridge.event({ event: { type: "session.idle", properties: { sessionID: "sub" } } });
    await bridge.event({ event: { type: "session.idle", properties: { sessionID: "old" } } });
    expect(
      reports.map(({ report }) => [report.hook_event_name, report.session_id, report.cwd]),
    ).toEqual([
      ["SessionStart", "old", "/work/old"],
      ["Stop", "old", "/work/old"],
    ]);
    // Without an inbox folder, sessions are listed without an inbox.
    expect(reports.every(({ inbox }) => inbox === undefined)).toBe(true);
  });

  it("says a failed turn, a step to allow and a question for the user, but not a stopped turn", async () => {
    const { client } = fakeClient({ s4: { directory: "/w" } });
    const bridge = start(client, { inbox: false });
    await bridge.event({
      event: {
        type: "session.error",
        properties: { sessionID: "s4", error: { name: "MessageAbortedError" } },
      },
    });
    await bridge.event({
      event: {
        type: "session.error",
        properties: { sessionID: "s4", error: { name: "APIError" } },
      },
    });
    await bridge.event({
      event: { type: "permission.updated", properties: { sessionID: "s4", title: "Run npm test" } },
    });
    await bridge.event({
      event: {
        type: "permission.asked",
        properties: { id: "p1", sessionID: "s4", permission: "bash", patterns: ["npm test"] },
      },
    });
    await bridge.event({
      event: {
        type: "question.asked",
        properties: { id: "q1", sessionID: "s4", questions: [{ question: "Which database?" }] },
      },
    });
    expect(reports.map(({ report }) => report)).toEqual([
      { hook_event_name: "SessionStart", session_id: "s4", cwd: "/w" },
      { hook_event_name: "StopFailure", session_id: "s4", cwd: "/w" },
      {
        hook_event_name: "Notification",
        session_id: "s4",
        cwd: "/w",
        notification_type: "permission_prompt",
        message: "Run npm test",
      },
      {
        hook_event_name: "Notification",
        session_id: "s4",
        cwd: "/w",
        notification_type: "permission_prompt",
        message: "bash npm test",
      },
      {
        hook_event_name: "Notification",
        session_id: "s4",
        cwd: "/w",
        notification_type: "elicitation_dialog",
        message: "Which database?",
      },
    ]);
  });

  describe("a step to allow", () => {
    const asked = {
      type: "permission.asked",
      properties: {
        id: "per_1",
        sessionID: "s6",
        permission: "bash",
        patterns: ["npm test"],
        metadata: { command: "npm test" },
        always: ["npm *"],
      },
    };
    const answer = (behavior: string) =>
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior } },
      });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

    it("is asked about out loud, and the user's yes answers OpenCode's prompt", async () => {
      const { client, replies } = fakeClient({ s6: { directory: "/work/game" } });
      const requests: ApprovalRequest[] = [];
      const bridge = start(client, {
        inbox: false,
        approve: async (request) => {
          requests.push(request);
          return answer("allow");
        },
      });
      await bridge.event({ event: asked });
      await settle();
      expect(requests).toEqual([
        {
          hook_event_name: "PermissionRequest",
          session_id: "s6",
          cwd: "/work/game",
          tool_name: "Bash",
          tool_input: { command: "npm test" },
        },
      ]);
      expect(replies).toEqual([
        { path: { id: "s6", permissionID: "per_1" }, body: { response: "once" } },
      ]);
    });

    it("is refused on a spoken no, and left on screen without a clear answer", async () => {
      for (const [printed, expected] of [
        [
          answer("deny"),
          [{ path: { id: "s6", permissionID: "per_1" }, body: { response: "reject" } }],
        ],
        ["{}", []],
        ["", []],
      ] as const) {
        const { client, replies } = fakeClient({ s6: { directory: "/w" } });
        const bridge = start(client, { inbox: false, approve: async () => printed });
        await bridge.event({ event: asked });
        await settle();
        expect(replies).toEqual(expected);
        await bridge.dispose();
      }
    });

    it("stops being asked once the user answers on screen", async () => {
      const { client, replies } = fakeClient({ s6: { directory: "/w" } });
      let stopped = false;
      const bridge = start(client, {
        inbox: false,
        approve: (_, signal) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => {
              stopped = true;
              resolve(answer("allow"));
            });
          }),
      });
      await bridge.event({ event: asked });
      await settle();
      await bridge.event({
        event: {
          type: "permission.replied",
          properties: { sessionID: "s6", requestID: "per_1", reply: "once" },
        },
      });
      await settle();
      expect(stopped).toBe(true);
      expect(replies).toEqual([]);
    });

    it("stops being asked when the session goes", async () => {
      const { client } = fakeClient({ s6: { directory: "/w" } });
      let stopped = false;
      const bridge = start(client, {
        inbox: false,
        approve: (_, signal) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => {
              stopped = true;
              resolve("{}");
            });
          }),
      });
      await bridge.event({ event: asked });
      await settle();
      await bridge.event({
        event: { type: "session.deleted", properties: { info: { id: "s6" } } },
      });
      expect(stopped).toBe(true);
    });
  });

  it("never lets a failure reach OpenCode", async () => {
    const client: OpenCodeClient = {
      session: {
        get: async () => {
          throw new Error("server gone");
        },
        messages: async () => {
          throw new Error("server gone");
        },
        promptAsync: async () => ({}),
      },
      postSessionIdPermissionsPermissionId: async () => ({}),
    };
    const bridge = start(client);
    await expect(
      bridge.event({ event: { type: "session.idle", properties: { sessionID: "s5" } } }),
    ).resolves.toBeUndefined();
    await expect(bridge.chatMessage({ sessionID: "s5" }, { parts: [] })).resolves.toBeUndefined();
  });
});

describe("a step OpenCode asks to allow", () => {
  it("is put as the Claude Code tool call Varys knows how to say", () => {
    const terms = (permission: string, patterns: string[], metadata = {}) =>
      inClaudeToolTerms({ id: "p", sessionID: "s", permission, patterns, metadata });
    expect(terms("bash", ["git push"], { command: "git push", description: "Push" })).toEqual({
      tool_name: "Bash",
      tool_input: { command: "git push", description: "Push" },
    });
    expect(terms("edit", ["src/a.ts"], { filepath: "/w/src/a.ts" })).toEqual({
      tool_name: "Edit",
      tool_input: { file_path: "/w/src/a.ts" },
    });
    expect(terms("read", ["notes.md"])).toEqual({
      tool_name: "Read",
      tool_input: { file_path: "notes.md" },
    });
    expect(terms("webfetch", ["https://example.com"])).toEqual({
      tool_name: "WebFetch",
      tool_input: { url: "https://example.com" },
    });
    expect(terms("external_directory", ["/etc/*"])).toEqual({
      tool_name: "external directory",
      tool_input: {},
    });
  });

  it("is answered as OpenCode asks, from what `varys approve` printed", () => {
    const printed = (behavior: string) =>
      JSON.stringify({ hookSpecificOutput: { decision: { behavior } } });
    expect(permissionResponse(printed("allow"))).toBe("once");
    expect(permissionResponse(printed("deny"))).toBe("reject");
    expect(permissionResponse("{}")).toBeUndefined();
    expect(permissionResponse("")).toBeUndefined();
  });
});

describe("the inbox line", () => {
  it("carries the user's words as Claude Code's inbox does", () => {
    expect(inboxWords('{"type":"user","message":{"role":"user","content":"hi"}}')).toBe("hi");
    expect(inboxWords('{"type":"user","message":{"content":"  "}}')).toBeUndefined();
    expect(inboxWords('{"type":"system"}')).toBeUndefined();
    expect(inboxWords("not json")).toBeUndefined();
  });

  it("is answered at start with Varys's context, read from Claude Code's form", () => {
    expect(startContext(varysAnswer)).toBe("Varys is running.");
    expect(startContext("{}")).toBeUndefined();
    expect(startContext("")).toBeUndefined();
  });
});
