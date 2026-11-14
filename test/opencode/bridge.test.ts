import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inboxMessage, sendToInbox } from "../../src/agents/session-inbox.js";
import {
  type Bridge,
  createBridge,
  inboxWords,
  type OpenCodeClient,
  type Report,
  startContext,
} from "../../src/opencode/bridge.js";

const varysAnswer = JSON.stringify({
  hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Varys is running." },
});

/** An OpenCode session with one exchange, and a record of what the bridge asked of it. */
function fakeClient(sessions: Record<string, { directory: string; parentID?: string }> = {}) {
  const prompts: unknown[] = [];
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
  };
  return { client, prompts };
}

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

  const start = (client: OpenCodeClient, { inbox = true } = {}) => {
    const inboxFolder = inbox ? join(folder, "inbox") : undefined;
    bridge = createBridge({
      client,
      directory: "/work/app",
      inboxFolder,
      notify: async (report, inbox) => {
        reports.push({ report, inbox });
        return report.hook_event_name === "SessionStart" ? varysAnswer : "{}";
      },
    });
    return bridge;
  };

  it("reports a session's start, prompt, finished turn and end in Claude Code's words", async () => {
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

  it("passes words from the inbox to the session, with the agent and model it last used", async () => {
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
    };
    const bridge = start(client);
    await expect(
      bridge.event({ event: { type: "session.idle", properties: { sessionID: "s5" } } }),
    ).resolves.toBeUndefined();
    await expect(bridge.chatMessage({ sessionID: "s5" }, { parts: [] })).resolves.toBeUndefined();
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
