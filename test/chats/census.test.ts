import { describe, expect, it } from "vitest";
import type { OpenSession, SessionAgent } from "../../src/agents/kind.js";
import { createCensus, runsUnder } from "../../src/chats/census.js";

function agent(id: string, list: () => Promise<OpenSession[] | undefined>): SessionAgent {
  return { id, label: id, shortLabel: id, can: { deliver: false }, openSessions: list };
}

describe("reading the agents' own lists of open sessions", () => {
  it("knows whether a process runs under another", () => {
    const rows = new Map([
      [30, { ppid: 20 }],
      [20, { ppid: 10 }],
      [10, { ppid: 1 }],
    ]);
    expect(runsUnder(rows, 30, 10)).toBe(true);
    expect(runsUnder(rows, 30, 99)).toBe(false);
    expect(runsUnder(rows, 77, 10)).toBe(false);
  });

  it("leaves out Varys's own runs and asks only agents that list their sessions", async () => {
    const read = createCensus({
      agents: [
        agent("claude-code", async () => [
          { sessionId: "user", state: "working", pid: 50 },
          { sessionId: "varys-run", state: "working", pid: 60 },
          { sessionId: "no-pid", state: "idle" },
        ]),
        { id: "cursor", label: "Cursor", shortLabel: "Cursor", can: { deliver: false } },
      ],
      ownPid: 10,
      processes: async () =>
        new Map([
          [50, { ppid: 2 }],
          [60, { ppid: 10 }],
        ]),
      now: () => 7,
    });
    expect(await read()).toEqual([
      {
        harness: "claude-code",
        readAt: 7,
        sessions: [
          { sessionId: "user", state: "working", pid: 50 },
          { sessionId: "no-pid", state: "idle" },
        ],
      },
    ]);
  });

  it("leaves an agent that couldn't list its sessions alone for a while", async () => {
    let clock = 0;
    let asked = 0;
    const read = createCensus({
      agents: [
        agent("codex", async () => {
          asked += 1;
          return undefined;
        }),
      ],
      retryMs: 1000,
      now: () => clock,
    });
    expect(await read()).toEqual([]);
    clock = 500;
    await read();
    expect(asked).toBe(1);
    clock = 1000;
    await read();
    expect(asked).toBe(2);
  });

  it("treats a list that throws as one it couldn't read", async () => {
    const read = createCensus({
      agents: [agent("claude-code", () => Promise.reject(new Error("boom")))],
    });
    expect(await read()).toEqual([]);
  });
});
