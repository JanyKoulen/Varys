import { describe, expect, it } from "vitest";
import { notificationMessage } from "../../src/cli/notify.js";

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
