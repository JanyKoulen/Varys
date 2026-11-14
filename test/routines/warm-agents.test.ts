import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentSession, AgentSessionOptions } from "../../src/core/providers.js";
import type { Routine } from "../../src/routines/routine.js";
import { createWarmAgents } from "../../src/routines/warm-agents.js";

const walkIn: Routine = {
  name: "walk-in",
  trigger: { on: "person_entered" },
  instructions: "Greet me.",
  tools: [{ kind: "read" }],
  attachFrame: false,
  cooldownMs: 0,
  timeoutMs: 60_000,
  enabled: true,
};

function sessionAgent() {
  const opened: (AgentSessionOptions & { closed: boolean })[] = [];
  const agent: Agent = {
    name: "claude-code",
    available: async () => ({ ok: true }),
    run: async () => ({ ok: true, spoken: "" }),
    openSession(options) {
      const record = { ...options, closed: false };
      opened.push(record);
      const session: AgentSession = {
        send: async () => ({ ok: true, spoken: "" }),
        get alive() {
          return !record.closed;
        },
        close: async () => {
          record.closed = true;
        },
      } as AgentSession;
      return session;
    },
  };
  return { agent, opened };
}

describe("warm agents", () => {
  let ids: number;
  beforeEach(() => {
    vi.useFakeTimers();
    ids = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const warmAgents = () => createWarmAgents({ newRunId: () => `run-${++ids}`, waitMs: 60_000 });

  it("starts one agent per routine and hands it to the routine's run once", () => {
    const { agent, opened } = sessionAgent();
    const warm = warmAgents();
    expect(warm.start(walkIn, agent)).toBe(true);
    expect(warm.start(walkIn, agent)).toBe(false);
    expect(opened.map((session) => session.runId)).toEqual(["run-1"]);
    expect(warm.take(walkIn, "claude-code")?.runId).toBe("run-1");
    expect(warm.take(walkIn, "claude-code")).toBeUndefined();
  });

  it("doesn't hand over an agent started with settings the routine no longer has", () => {
    const { agent, opened } = sessionAgent();
    const warm = warmAgents();
    warm.start(walkIn, agent);
    expect(warm.take({ ...walkIn, model: "haiku" }, "claude-code")).toBeUndefined();
    expect(opened[0]?.closed).toBe(true);
  });

  it("closes an agent its routine didn't use in time, or when told to", async () => {
    const { agent, opened } = sessionAgent();
    const warm = warmAgents();
    warm.start(walkIn, agent);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(opened[0]?.closed).toBe(true);
    expect(warm.take(walkIn, "claude-code")).toBeUndefined();

    warm.start(walkIn, agent);
    await warm.close();
    expect(opened[1]?.closed).toBe(true);
  });

  it("starts nothing for an agent that can't keep a session open", () => {
    const { openSession: _, ...plain } = sessionAgent().agent;
    expect(warmAgents().start(walkIn, plain)).toBe(false);
  });
});
