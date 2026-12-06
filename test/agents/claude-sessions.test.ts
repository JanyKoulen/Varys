import { describe, expect, it } from "vitest";
import { parseClaudeSessions } from "../../src/agents/claude-sessions.js";

describe("Claude Code's list of open sessions", () => {
  it("reads what each live session does and waits on", () => {
    const list = JSON.stringify([
      {
        kind: "interactive",
        cwd: "/code/app",
        startedAt: 1,
        sessionId: "s1",
        pid: 11,
        status: "busy",
      },
      {
        kind: "interactive",
        cwd: "/code/site",
        startedAt: 2,
        sessionId: "s2",
        pid: 12,
        status: "waiting",
        waitingFor: "permission prompt",
        name: "auth refactor",
      },
      {
        kind: "interactive",
        cwd: "/code/docs",
        startedAt: 3,
        sessionId: "s3",
        pid: 13,
        status: "waiting",
        waitingFor: "input needed",
      },
      {
        kind: "interactive",
        cwd: "/code/game",
        startedAt: 4,
        sessionId: "s4",
        pid: 14,
        status: "idle",
      },
      {
        kind: "background",
        cwd: "/code/api",
        startedAt: 5,
        id: "ab12",
        sessionId: "s5",
        pid: 15,
        status: "idle",
        state: "done",
      },
    ]);
    expect(parseClaudeSessions(list)).toEqual([
      { sessionId: "s1", folder: "/code/app", pid: 11, state: "working" },
      {
        sessionId: "s2",
        folder: "/code/site",
        pid: 12,
        state: "approval",
        note: "Needs your permission.",
        name: "auth refactor",
      },
      {
        sessionId: "s3",
        folder: "/code/docs",
        pid: 13,
        state: "approval",
        note: "Has a question for you.",
        asks: true,
      },
      { sessionId: "s4", folder: "/code/game", pid: 14, state: "idle" },
      { sessionId: "s5", folder: "/code/api", pid: 15, state: "waiting" },
    ]);
  });

  it("reads background sessions whose process has exited by their state, and leaves out stopped ones", () => {
    const list = JSON.stringify([
      { kind: "background", cwd: "/a", sessionId: "s1", state: "working" },
      { kind: "background", cwd: "/b", sessionId: "s2", state: "blocked" },
      { kind: "background", cwd: "/c", sessionId: "s3", state: "failed" },
      { kind: "background", cwd: "/d", sessionId: "s4", state: "stopped" },
      { kind: "background", cwd: "/e", sessionId: "s5", state: "something new" },
    ]);
    expect(
      parseClaudeSessions(list)?.map(({ sessionId, state, note }) => ({ sessionId, state, note })),
    ).toEqual([
      { sessionId: "s1", state: "working", note: undefined },
      { sessionId: "s2", state: "approval", note: "Needs you." },
      { sessionId: "s3", state: "waiting", note: "Stopped because of an error." },
    ]);
  });

  it("skips rows it can't match to a session, and says when the output isn't the list", () => {
    expect(parseClaudeSessions(JSON.stringify([{ cwd: "/a", status: "busy" }, "x", null]))).toEqual(
      [],
    );
    expect(parseClaudeSessions("Usage: claude agents [options]")).toBeUndefined();
    expect(parseClaudeSessions(JSON.stringify({ sessions: [] }))).toBeUndefined();
  });
});
