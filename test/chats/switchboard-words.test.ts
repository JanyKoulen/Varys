import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../../src/chats/agent-registry.js";
import { otherSessionsNote } from "../../src/chats/switchboard-words.js";

const session = (more: Partial<AgentStatus> & { id: string; name: string }): AgentStatus => ({
  lastActive: 0,
  ...more,
});

describe("the user's other sessions, for an agent", () => {
  it("names each one's agent and folder, the ones that need the user first", () => {
    expect(
      otherSessionsNote([
        session({ id: "1", name: "docs", state: "idle", lastActive: 9 }),
        session({
          id: "2",
          name: "website",
          state: "working",
          harness: "codex",
          folder: "/code/website",
          note: "Fix the login.",
        }),
        session({
          id: "3",
          name: "api",
          state: "approval",
          harness: "claude-code",
          folder: "/code/api",
          note: "Needs your permission.",
        }),
        session({ id: "4", name: "old", state: "ended" }),
      ]),
    ).toBe(
      "The user's other agent sessions on this computer: api (Claude Code in /code/api) needs your approval: Needs your permission. website (Codex in /code/website) is working: Fix the login. docs is idle.",
    );
  });

  it("says nothing when there are none, and counts the ones past the first eight", () => {
    expect(otherSessionsNote([])).toBe("");
    const many = Array.from({ length: 10 }, (_, index) =>
      session({ id: `${index}`, name: `s${index}`, state: "idle" }),
    );
    expect(otherSessionsNote(many)).toMatch(/s7 is idle\. And 2 more\.$/);
  });
});
