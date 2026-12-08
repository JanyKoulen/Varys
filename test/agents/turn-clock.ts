import { vi } from "vitest";
import type { AgentReply, AgentSession } from "../../src/core/providers.js";

/**
 * Runs a 500 ms turn on a clock only the test moves: the agent uses a tool 300 ms in, and the
 * user says they are done 700 ms in, past the turn's limit unless the tool started it over. The
 * agent's fake uses its tool as soon as the turn starts, and answers once words are added to it.
 */
export async function turnPastItsLimit(session: AgentSession, prompt: string): Promise<AgentReply> {
  let started = () => {};
  let used = () => {};
  const turnStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const toolUsed = new Promise<void>((resolve) => {
    used = resolve;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const reply = session.send({
      prompt,
      timeoutMs: 500,
      onProgress: (event) => (event.type === "started" ? started() : used()),
    });
    await turnStarted;
    vi.advanceTimersByTime(300);
    await toolUsed;
    vi.advanceTimersByTime(400);
    session.steer?.("I'm done.");
    return await reply;
  } finally {
    vi.useRealTimers();
  }
}
