import { describe, expect, it } from "vitest";
import { agentKinds } from "../../src/agents/kinds.js";
import type { AgentStatus } from "../../src/chats/agent-registry.js";
import { otherSessionsNote, statusLine } from "../../src/chats/switchboard-words.js";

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
          needs: "permission",
          note: "Needs your permission.",
        }),
        session({ id: "4", name: "old", state: "ended" }),
      ]),
    ).toBe(
      "The user's other agent sessions on this computer: api (Claude Code in /code/api) needs your permission. website (Codex in /code/website) is working: Fix the login. docs is idle.",
    );
  });

  it("names an agent config.json adds by its label", () => {
    const aider = agentKinds({
      aider: { command: "aider", args: [], checkArgs: [], label: "Aider" },
    });
    const sessions = [session({ id: "1", name: "game", state: "working", harness: "aider" })];
    expect(otherSessionsNote(sessions, aider)).toContain("game (Aider) is working.");
    expect(otherSessionsNote(sessions)).toContain("game is working.");
  });

  it("says nothing when there are none, and counts the ones past the first eight", () => {
    expect(otherSessionsNote([])).toBe("");
    const many = Array.from({ length: 10 }, (_, index) =>
      session({ id: `${index}`, name: `s${index}`, state: "idle" }),
    );
    expect(otherSessionsNote(many)).toMatch(/s7 is idle\. And 2 more\.$/);
  });
});

describe("a session's state in a sentence", () => {
  it("says what a session needs the user for, without the words again", () => {
    const api = session({ id: "1", name: "api", state: "approval" });
    expect(statusLine({ ...api, needs: "answer", note: "Has a question for you." })).toBe(
      "api has a question for you.",
    );
    expect(statusLine({ ...api, needs: "permission", note: "Claude wants to run Bash." })).toBe(
      "api needs your permission: Claude wants to run Bash.",
    );
    expect(statusLine({ ...api, note: "Needs you." })).toBe("api needs your approval.");
    expect(
      statusLine({ ...api, state: "waiting", failed: true, note: "Stopped because of an error." }),
    ).toBe("api stopped because of an error.");
  });
});
