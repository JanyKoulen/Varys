import { describe, expect, it } from "vitest";
import { agentKinds } from "../../src/agents/kinds.js";
import { hookStatus, notificationMessage, spokenReply } from "../../src/chats/notify.js";

const cwd = "/home/user/projects/varys";

describe("notificationMessage", () => {
  it("summarises a finished turn with the first sentence of the reply", () => {
    expect(
      notificationMessage("claude-code", {
        hook_event_name: "Stop",
        cwd,
        last_assistant_message: "The **refactor** is done. I also updated the tests.",
      }),
    ).toBe("Claude Code finished in varys: The refactor is done.");
  });

  it("handles Codex's notify payload", () => {
    expect(
      notificationMessage("codex", {
        type: "agent-turn-complete",
        cwd,
        "last-assistant-message": "Build is green",
      }),
    ).toBe("Codex finished in varys: Build is green");
  });

  it("names an agent added in config.json", () => {
    const kinds = agentKinds({
      aider: { label: "Aider", command: "aider", args: [], checkArgs: ["--version"] },
    });
    expect(notificationMessage("aider", { hook_event_name: "Stop", cwd }, kinds)).toBe(
      "Aider finished in varys.",
    );
  });

  it("shortens long replies and drops code blocks", () => {
    const message = notificationMessage("codex", {
      hook_event_name: "Stop",
      last_assistant_message: `\`\`\`ts\nconst x = 1;\n\`\`\`\n${"word ".repeat(100)}`,
    });
    expect(message).not.toContain("const x");
    expect(message?.length).toBeLessThan(230);
  });

  it.each([
    [
      { hook_event_name: "Notification", notification_type: "permission_prompt", cwd },
      "needs your input in varys",
    ],
    [
      { hook_event_name: "Notification", notification_type: "idle_prompt", cwd },
      "is waiting for you",
    ],
    [{ hook_event_name: "Notification", message: "Custom note." }, "Claude Code: Custom note."],
    [{ hook_event_name: "PermissionRequest", cwd }, "needs your permission in varys"],
    [{ hook_event_name: "StopFailure", error: "rate_limit" }, "usage limit"],
    [{ hook_event_name: "StopFailure", error: "authentication_failed" }, "isn't logged in"],
    [{ hook_event_name: "StopFailure", error: "server_error" }, "because of an error"],
    [{ hook_event_name: "Stop" }, "Claude Code finished."],
  ])("describes %j", (payload, expected) => {
    expect(notificationMessage("claude-code", payload)).toContain(expected);
  });

  it("ignores payloads it doesn't announce", () => {
    expect(notificationMessage("claude-code", { hook_event_name: "PreToolUse" })).toBeUndefined();
    expect(notificationMessage("claude-code", { hook_event_name: "Notification" })).toBeUndefined();
    expect(notificationMessage("claude-code", null)).toBeUndefined();
    expect(notificationMessage("claude-code", "text")).toBeUndefined();
  });
});

describe("hook status", () => {
  const origin = { session_id: "s1", cwd: "/work/app" };

  it("keeps where the session's transcript is, for its title", () => {
    expect(
      hookStatus({
        ...origin,
        transcript_path: "/Users/me/.claude/projects/app/s1.jsonl",
        hook_event_name: "SessionStart",
      }),
    ).toEqual({
      end: false,
      event: "SessionStart",
      sessionId: "s1",
      folder: "/work/app",
      transcript: "/Users/me/.claude/projects/app/s1.jsonl",
      state: "idle",
    });
  });

  it("turns hook events into what the session is doing", () => {
    expect(hookStatus({ ...origin, hook_event_name: "SessionStart", source: "startup" })).toEqual({
      end: false,
      event: "SessionStart",
      sessionId: "s1",
      folder: "/work/app",
      state: "idle",
    });
    expect(
      hookStatus({
        ...origin,
        hook_event_name: "UserPromptSubmit",
        prompt: "Fix the zap. Then test.",
      }),
    ).toEqual({
      end: false,
      event: "UserPromptSubmit",
      sessionId: "s1",
      folder: "/work/app",
      state: "working",
      note: "Fix the zap.",
      task: "Fix the zap. Then test.",
    });
    expect(
      hookStatus({ hook_event_name: "Stop", last_assistant_message: "**Done.** Pushed." }),
    ).toEqual({
      end: false,
      event: "Stop",
      state: "waiting",
      note: "Done.",
      reply: "Done. Pushed.",
    });
    expect(hookStatus({ "thread-id": "t1", type: "agent-turn-complete" })).toEqual({
      end: false,
      event: "agent-turn-complete",
      sessionId: "t1",
      state: "waiting",
    });
  });

  it("keeps a finished turn's last message as words to say, without markdown", () => {
    expect(
      spokenReply(
        "## Result\n\n- **3 tests** fixed\n- see [the docs](https://x.dev)\n\n```ts\nx()\n```",
      ),
    ).toBe("Result 3 tests fixed see the docs");
    const long = `${"This sentence is fine. ".repeat(60)}`;
    const said = spokenReply(long);
    expect(said.length).toBeLessThanOrEqual(800);
    expect(said.endsWith("fine.")).toBe(true);
  });

  it("tells a permission prompt and a long wait apart from other notifications", () => {
    expect(
      hookStatus({ hook_event_name: "Notification", notification_type: "idle_prompt" }),
    ).toMatchObject({ state: "idle" });
    expect(
      hookStatus({
        hook_event_name: "Notification",
        notification_type: "permission_prompt",
        message: "Claude needs your permission to use Bash",
      }),
    ).toMatchObject({ state: "approval", note: "Claude needs your permission to use Bash" });
    expect(
      hookStatus({ hook_event_name: "Notification", message: "Pick a database." }),
    ).toMatchObject({ state: "waiting", note: "Pick a database." });
    expect(hookStatus({ hook_event_name: "PermissionRequest" })).toMatchObject({
      state: "approval",
    });
  });

  it("ends a session on exit, but not on /clear", () => {
    expect(hookStatus({ ...origin, hook_event_name: "SessionEnd" })).toEqual({
      end: true,
      event: "SessionEnd",
      sessionId: "s1",
      folder: "/work/app",
    });
    expect(hookStatus({ hook_event_name: "SessionEnd", reason: "clear" })).toBeUndefined();
    expect(hookStatus({ hook_event_name: "PreToolUse" })).toBeUndefined();
    expect(hookStatus({ cwd: "/work/app" })).toBeUndefined();
    expect(hookStatus(null)).toBeUndefined();
  });
});
