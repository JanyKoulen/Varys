import { describe, expect, it } from "vitest";
import { agentKinds } from "../../src/agents/kinds.js";
import {
  inClaudeCodeTerms,
  notificationMessage,
  parseHookStatus,
  spokenReply,
} from "../../src/chats/notify.js";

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
      parseHookStatus({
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
    expect(
      parseHookStatus({ ...origin, hook_event_name: "SessionStart", source: "startup" }),
    ).toEqual({
      end: false,
      event: "SessionStart",
      sessionId: "s1",
      folder: "/work/app",
      state: "idle",
    });
    expect(
      parseHookStatus({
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
      parseHookStatus({ hook_event_name: "Stop", last_assistant_message: "**Done.** Pushed." }),
    ).toEqual({
      end: false,
      event: "Stop",
      state: "waiting",
      note: "Done.",
      reply: "Done. Pushed.",
    });
    expect(parseHookStatus({ "thread-id": "t1", type: "agent-turn-complete" })).toEqual({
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
      parseHookStatus({ hook_event_name: "Notification", notification_type: "idle_prompt" }),
    ).toMatchObject({ state: "idle" });
    expect(
      parseHookStatus({
        hook_event_name: "Notification",
        notification_type: "permission_prompt",
        message: "Claude needs your permission to use Bash",
      }),
    ).toMatchObject({
      state: "approval",
      needs: "permission",
      note: "Claude needs your permission to use Bash",
    });
    expect(
      parseHookStatus({ hook_event_name: "Notification", message: "Pick a database." }),
    ).toMatchObject({ state: "waiting", note: "Pick a database." });
    expect(parseHookStatus({ hook_event_name: "PermissionRequest" })).toEqual(
      expect.objectContaining({ state: "approval", needs: "permission" }),
    );
    expect(parseHookStatus({ hook_event_name: "PermissionRequest" })).not.toHaveProperty("note");
    expect(parseHookStatus({ hook_event_name: "StopFailure" })).toMatchObject({
      state: "waiting",
      failed: true,
    });
  });

  it("ends a session on exit, but not on /clear", () => {
    expect(parseHookStatus({ ...origin, hook_event_name: "SessionEnd" })).toEqual({
      end: true,
      event: "SessionEnd",
      sessionId: "s1",
      folder: "/work/app",
    });
    expect(parseHookStatus({ hook_event_name: "SessionEnd", reason: "clear" })).toBeUndefined();
    expect(parseHookStatus({ hook_event_name: "PreToolUse" })).toBeUndefined();
    expect(parseHookStatus({ cwd: "/work/app" })).toBeUndefined();
    expect(parseHookStatus(null)).toBeUndefined();
  });
});

describe("hooks of other agents", () => {
  const status = (payload: unknown) => parseHookStatus(inClaudeCodeTerms(payload));

  it("reads Gemini CLI's turns: BeforeAgent starts one, AfterAgent ends it with its reply", () => {
    const common = { session_id: "g-1", cwd: "/home/sam/my-app", transcript_path: "/tmp/g-1.json" };
    expect(status({ ...common, hook_event_name: "SessionStart", source: "startup" })).toMatchObject(
      {
        event: "SessionStart",
        sessionId: "g-1",
        folder: "/home/sam/my-app",
        state: "idle",
      },
    );
    expect(
      status({ ...common, hook_event_name: "BeforeAgent", prompt: "Fix the login test" }),
    ).toMatchObject({ event: "UserPromptSubmit", state: "working", task: "Fix the login test" });
    expect(
      status({
        ...common,
        hook_event_name: "AfterAgent",
        prompt: "Fix the login test",
        prompt_response: "The login test passes now. I changed one line.",
      }),
    ).toMatchObject({
      event: "Stop",
      state: "waiting",
      reply: "The login test passes now. I changed one line.",
    });
    expect(status({ ...common, hook_event_name: "SessionEnd", reason: "exit" })).toEqual({
      end: true,
      event: "SessionEnd",
      sessionId: "g-1",
      folder: "/home/sam/my-app",
    });
  });

  it("says Gemini CLI needs the user when it asks to run a tool", () => {
    const payload = inClaudeCodeTerms({
      hook_event_name: "Notification",
      notification_type: "ToolPermission",
      message: "Allow run_shell_command?",
      cwd: "/home/sam/my-app",
    });
    expect(notificationMessage("gemini", payload)).toBe("gemini needs your input in my-app.");
    expect(parseHookStatus(payload)).toMatchObject({ state: "approval" });
  });

  it("reads Cursor's chat id, folder and reply", () => {
    const common = {
      conversation_id: "c-9",
      generation_id: "gen-1",
      workspace_roots: ["/home/sam/shop", "/home/sam/shared"],
      cursor_version: "2.4.0",
    };
    expect(status({ ...common, hook_event_name: "sessionStart", session_id: "c-9" })).toMatchObject(
      {
        event: "SessionStart",
        sessionId: "c-9",
        folder: "/home/sam/shop",
        state: "idle",
      },
    );
    expect(
      status({ ...common, hook_event_name: "beforeSubmitPrompt", prompt: "Add a cart badge" }),
    ).toMatchObject({ event: "UserPromptSubmit", state: "working", task: "Add a cart badge" });
    expect(
      status({ ...common, hook_event_name: "afterAgentResponse", text: "Added the **badge**." }),
    ).toMatchObject({
      event: "Stop",
      sessionId: "c-9",
      state: "waiting",
      reply: "Added the badge.",
    });
    expect(
      status({ ...common, hook_event_name: "sessionEnd", reason: "user_close" }),
    ).toMatchObject({
      end: true,
      sessionId: "c-9",
    });
  });

  it("adds nothing for Cursor's stop after a reply, ends a stopped turn quietly, says a failed one", () => {
    const common = { conversation_id: "c-9", workspace_roots: ["/home/sam/shop"] };
    expect(inClaudeCodeTerms({ ...common, hook_event_name: "stop", status: "completed" })).toBe(
      undefined,
    );
    expect(status({ ...common, hook_event_name: "stop", status: "aborted" })).toMatchObject({
      event: "Stop",
      state: "waiting",
    });
    const failed = inClaudeCodeTerms({ ...common, hook_event_name: "stop", status: "error" });
    expect(notificationMessage("cursor", failed)).toBe(
      "Cursor stopped in shop because of an error.",
    );
  });

  it("passes Claude Code's and Codex's payloads on as they are", () => {
    const claude = { hook_event_name: "Stop", session_id: "s", last_assistant_message: "Done." };
    const codex = { type: "agent-turn-complete", "last-assistant-message": "Done." };
    expect(inClaudeCodeTerms(claude)).toBe(claude);
    expect(inClaudeCodeTerms(codex)).toBe(codex);
    expect(inClaudeCodeTerms({ hook_event_name: "constructor" })).toEqual({
      hook_event_name: "constructor",
    });
    expect(inClaudeCodeTerms("not an object")).toBe("not an object");
  });
});
