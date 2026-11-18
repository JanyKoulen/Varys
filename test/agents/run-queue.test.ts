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

  it("lets what the user asked for wait ahead of Varys's own runs", async () => {
    const controlled = controlledAgent();
    const queue = createRunQueue(controlled.agent);

    const started: string[] = [];
    const replies = [
      queue.run(request("routine")),
      queue.run(request("own")),
      queue.run({ ...request("first"), asked: true }),
      queue.run({ ...request("second"), asked: true }),
    ];
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      started.push(controlled.running[0]?.runId ?? "");
      await controlled.finishNext();
    }

    await Promise.all(replies);
    expect(started).toEqual(["routine", "first", "second", "own"]);
    expect(controlled.maxConcurrent()).toBe(1);
  });

  it("drops Varys's own runs to make room before anything the user asked for", async () => {
    const controlled = controlledAgent();
    const queue = createRunQueue(controlled.agent, { maxPending: 2 });

    const active = queue.run(request("active"));
    const asked = queue.run({ ...request("asked"), asked: true });
    const own = queue.run(request("own"));
    const later = queue.run(request("later"));

    // The user's request waited longest, yet Varys's own oldest run goes instead.
    expect(await own).toMatchObject({ ok: false, error: "busy" });
    for (let i = 0; i < 3; i++) {
      await controlled.finishNext();
    }
    expect((await Promise.all([active, asked, later])).map((reply) => reply.spoken)).toEqual([
      "active",
      "asked",
      "later",
    ]);
  });

  it("drops the oldest of the user's requests only when nothing else waits", async () => {
    const controlled = controlledAgent();
    const queue = createRunQueue(controlled.agent, { maxPending: 1 });

    const active = queue.run(request("active"));
    const oldest = queue.run({ ...request("oldest"), asked: true });
    const own = queue.run(request("own"));
    // Varys's own run made room for nobody: it is the one dropped.
    expect(await own).toMatchObject({ ok: false, error: "busy" });
    const newest = queue.run({ ...request("newest"), asked: true });

    expect(await oldest).toMatchObject({ ok: false, error: "busy" });
    await controlled.finishNext();
    await controlled.finishNext();
    expect(await active).toMatchObject({ spoken: "active" });
    expect(await newest).toMatchObject({ spoken: "newest" });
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

  it("never holds back what the user asked for", async () => {
    const queue = createRunQueue(
      {
        name: "instant",
        available: async () => ({ ok: true }),
        run: async (req) => ({ ok: true, spoken: req.runId }),
      },
      { maxUnaskedRunsPerHour: 1 },
    );

    for (const id of ["1", "2", "3"]) {
      expect(await queue.run({ ...request(id), asked: true })).toMatchObject({ ok: true });
    }
    expect(queue.unaskedRunsThisHour()).toBe(0);
  });

  it("stops runs nobody asked for after too many in an hour, and lets them go again later", async () => {
    let now = new Date(2026, 9, 18, 9, 0);
    const queue = createRunQueue(
      {
        name: "instant",
        available: async () => ({ ok: true }),
        run: async (req) => ({ ok: true, spoken: req.runId }),
      },
      { maxUnaskedRunsPerHour: 2, now: () => now },
    );

    expect((await queue.run(request("1"))).ok).toBe(true);
    now = new Date(2026, 9, 18, 9, 30);
    expect((await queue.run(request("2"))).ok).toBe(true);
    expect(await queue.run(request("3"))).toMatchObject({ ok: false, error: "run_limit" });
    // What the user asks for still runs.
    expect(await queue.run({ ...request("4"), asked: true })).toMatchObject({ ok: true });
    expect(queue.unaskedRunsThisHour()).toBe(2);

    // An hour after the first, there is room for one again.
    now = new Date(2026, 9, 18, 10, 1);
    expect(queue.unaskedRunsThisHour()).toBe(1);
    expect((await queue.run(request("5"))).ok).toBe(true);
    expect(await queue.run(request("6"))).toMatchObject({ ok: false, error: "run_limit" });
  });

  it("lets the user's turns in a session through, and stops its own", async () => {
    const queue = createRunQueue(
      {
        name: "sessions",
        available: async () => ({ ok: true }),
        run: async (req) => ({ ok: true, spoken: req.runId }),
        openSession: () => ({
          alive: true,
          send: async (turn) => ({ ok: true, spoken: turn.prompt }),
          close: async () => {},
        }),
      },
      { maxUnaskedRunsPerHour: 1 },
    );
    const session = queue.openSession?.({ runId: "r1", tools: [] });
    const turn = (prompt: string, asked?: boolean) => ({
      prompt,
      timeoutMs: 1000,
      ...(asked === undefined ? {} : { asked }),
    });
    expect(await session?.send(turn("look back"))).toMatchObject({ ok: true });
    expect(await session?.send(turn("look back again"))).toMatchObject({ error: "run_limit" });
    expect(await session?.send(turn("what time is it", true))).toMatchObject({
      ok: true,
      spoken: "what time is it",
    });
  });

  it("passes a request to shorten a session on, counted as a run nobody asked for", async () => {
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
      { maxUnaskedRunsPerHour: 1 },
    );
    const session = queue.openSession?.({ runId: "r1", tools: [] });
    expect(await session?.compact?.("Keep the diary.")).toBe(true);
    expect(focuses).toEqual(["Keep the diary."]);
    // Over the hour's limit, it isn't asked.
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
