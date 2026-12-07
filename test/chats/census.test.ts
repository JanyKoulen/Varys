import { describe, expect, it } from "vitest";
import type { OpenSession, SessionAgent } from "../../src/agents/kind.js";
import { createCensus } from "../../src/chats/census.js";
import { runsUnder } from "../../src/chats/harness.js";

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

  it("backs off from an agent that can't list its sessions, doubling up to a limit", async () => {
    let clock = 0;
    const asked: number[] = [];
    const read = createCensus({
      agents: [
        agent("codex", async () => {
          asked.push(clock);
          return undefined;
        }),
      ],
      quietMs: 1000,
      maxRestMs: 3000,
      now: () => clock,
    });
    for (clock = 0; clock <= 12_000; clock += 500) expect(await read()).toEqual([]);
    // 1 s, then 2 s, then 3 s at most.
    expect(asked).toEqual([0, 1000, 3000, 6000, 9000, 12_000]);
  });

  it("reads an agent at every poll only while it has sessions open", async () => {
    let clock = 0;
    let listed: OpenSession[] = [];
    const asked: number[] = [];
    let open = false;
    const read = createCensus({
      agents: [
        agent("claude-code", async () => {
          asked.push(clock);
          return listed;
        }),
      ],
      quietMs: 300_000,
      now: () => clock,
    });
    const poll = async (until: number) => {
      for (; clock < until; clock += 30_000) await read(undefined, () => open);
    };
    // No session: read once at start, then every five minutes.
    await poll(600_000);
    expect(asked).toEqual([0, 300_000]);
    // A session on the list: read at every poll.
    listed = [{ sessionId: "a", state: "working" }];
    await poll(720_000);
    expect(asked.slice(2)).toEqual([600_000, 630_000, 660_000, 690_000]);
    // Gone from the list: read once more, as it ended, then rarely again.
    listed = [];
    asked.length = 0;
    await poll(1_200_000);
    expect(asked).toEqual([720_000, 1_020_000]);
    // A hook reported a session the list hasn't shown yet: read at every poll.
    open = true;
    asked.length = 0;
    await poll(1_290_000);
    expect(asked).toEqual([1_200_000, 1_230_000, 1_260_000]);
  });

  it("doesn't read an agent faster for Varys's own runs", async () => {
    let clock = 0;
    let asked = 0;
    const read = createCensus({
      agents: [
        agent("claude-code", async () => {
          asked += 1;
          return [{ sessionId: "varys-run", state: "working", pid: 60 }];
        }),
      ],
      ownPid: 10,
      processes: async () => new Map([[60, { ppid: 10 }]]),
      now: () => clock,
    });
    expect(await read()).toEqual([{ harness: "claude-code", sessions: [], readAt: 0 }]);
    clock = 30_000;
    expect(await read()).toEqual([]);
    expect(asked).toBe(1);
  });

  it("reads the processes only when a list gives a session's process", async () => {
    let read = 0;
    let listed: OpenSession[] = [{ sessionId: "a", state: "idle" }];
    const census = createCensus({
      agents: [agent("codex", async () => listed)],
      ownPid: 10,
      processes: async () => {
        read += 1;
        return new Map();
      },
    });
    await census();
    expect(read).toBe(0);
    listed = [{ sessionId: "a", state: "idle", pid: 50 }];
    await census();
    expect(read).toBe(1);
  });

  it("treats a list that throws as one it couldn't read", async () => {
    const read = createCensus({
      agents: [agent("claude-code", () => Promise.reject(new Error("boom")))],
    });
    expect(await read()).toEqual([]);
  });
});
