import { describe, expect, it } from "vitest";
import { createRunQueue } from "../../src/agents/run-queue.js";
import type { Agent, AgentReply, AgentRequest } from "../../src/core/providers.js";

function request(runId: string): AgentRequest {
  return { runId, prompt: runId, tools: [], persist: false, timeoutMs: 1000 };
}

/** An agent whose runs finish only when the test says so. */
function controlledAgent() {
  const running: { runId: string; finish: () => void }[] = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  const agent: Agent = {
    name: "controlled",
    async available() {
      return { ok: true };
    },
    run(req) {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      return new Promise<AgentReply>((resolve) => {
        running.push({
          runId: req.runId,
          finish: () => {
            concurrent -= 1;
            resolve({ ok: true, spoken: req.runId });
          },
        });
      });
    },
  };
  return {
    agent,
    running,
    maxConcurrent: () => maxConcurrent,
    async finishNext() {
      await new Promise((resolve) => setTimeout(resolve, 0));
      running.shift()?.finish();
    },
  };
}

describe("run queue", () => {
  it("runs one request at a time in order", async () => {
    const controlled = controlledAgent();
    const queue = createRunQueue(controlled.agent);

    const replies = [queue.run(request("a")), queue.run(request("b")), queue.run(request("c"))];
    expect(queue.pending()).toBe(2);
    for (let i = 0; i < 3; i++) {
      await controlled.finishNext();
    }

    expect((await Promise.all(replies)).map((reply) => reply.spoken)).toEqual(["a", "b", "c"]);
    expect(controlled.maxConcurrent()).toBe(1);
    expect(queue.name).toBe("controlled");
  });

  it("drops the oldest waiting request when the queue is full", async () => {
    const controlled = controlledAgent();
    const queue = createRunQueue(controlled.agent, { maxPending: 2 });

    const active = queue.run(request("active"));
    const oldest = queue.run(request("oldest"));
    const middle = queue.run(request("middle"));
    const newest = queue.run(request("newest"));

    expect(await oldest).toMatchObject({ ok: false, error: "busy" });
    for (let i = 0; i < 3; i++) {
      await controlled.finishNext();
    }
    expect((await Promise.all([active, middle, newest])).map((reply) => reply.spoken)).toEqual([
      "active",
      "middle",
      "newest",
    ]);
  });

  it("removes a waiting request when it is cancelled", async () => {
    const controlled = controlledAgent();
    const queue = createRunQueue(controlled.agent);
    const controller = new AbortController();

    const active = queue.run(request("active"));
    const cancelled = queue.run(request("cancelled"), controller.signal);
    controller.abort();

    expect(await cancelled).toMatchObject({ ok: false, error: "cancelled" });
    expect(queue.pending()).toBe(0);
    await controlled.finishNext();
    expect(await active).toMatchObject({ spoken: "active" });
  });

  it("turns away an already cancelled request without taking a waiting run's place", async () => {
    const controlled = controlledAgent();
    const queue = createRunQueue(controlled.agent, { maxPending: 1 });

    const active = queue.run(request("active"));
    const waiting = queue.run(request("waiting"));
    const cancelled = queue.run(request("cancelled"), AbortSignal.abort());

    expect(queue.pending()).toBe(1);
    await controlled.finishNext();
    await controlled.finishNext();
    expect(await cancelled).toMatchObject({ ok: false, error: "cancelled" });
    expect(await waiting).toMatchObject({ ok: true, spoken: "waiting" });
    expect(await active).toMatchObject({ ok: true, spoken: "active" });
  });

  it("enforces the daily cap and resets it the next day", async () => {
    let now = new Date(2026, 9, 18, 9, 0);
    const queue = createRunQueue(
      {
        name: "instant",
        available: async () => ({ ok: true }),
        run: async (req) => ({ ok: true, spoken: req.runId }),
      },
      { maxRunsPerDay: 2, now: () => now },
    );

    expect((await queue.run(request("1"))).ok).toBe(true);
    expect((await queue.run(request("2"))).ok).toBe(true);
    expect(await queue.run(request("3"))).toMatchObject({ ok: false, error: "daily_limit" });
    expect(queue.runsToday()).toBe(2);

    now = new Date(2026, 9, 19, 0, 1);
    expect((await queue.run(request("4"))).ok).toBe(true);
    expect(queue.runsToday()).toBe(1);
  });

  it("passes a request to shorten a session on, counted as a run", async () => {
    const focuses: string[] = [];
    const queue = createRunQueue(
      {
        name: "sessions",
        available: async () => ({ ok: true }),
        run: async (req) => ({ ok: true, spoken: req.runId }),
        openSession: () => ({
          alive: true,
          send: async () => ({ ok: true, spoken: "Done." }),
          compact: async (focus) => {
            focuses.push(focus);
            return true;
          },
          close: async () => {},
        }),
      },
      { maxRunsPerDay: 1 },
    );
    const session = queue.openSession?.({ runId: "r1", tools: [] });
    expect(await session?.compact?.("Keep the diary.")).toBe(true);
    expect(focuses).toEqual(["Keep the diary."]);
    // Over the day's limit, it isn't asked.
    expect(await session?.compact?.("Keep the diary.")).toBe(false);
    expect(focuses).toHaveLength(1);
  });

  it("turns an agent that throws into a crash reply and keeps going", async () => {
    let calls = 0;
    const queue = createRunQueue({
      name: "flaky",
      available: async () => ({ ok: true }),
      run: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("boom");
        }
        return { ok: true, spoken: "fine" };
      },
    });

    const [first, second] = await Promise.all([queue.run(request("1")), queue.run(request("2"))]);
    expect(first).toMatchObject({ ok: false, error: "crash", detail: "boom" });
    expect(second).toMatchObject({ ok: true, spoken: "fine" });
  });
});
