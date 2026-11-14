import { describe, expect, it, vi } from "vitest";
import { createAsking } from "../../src/app/asking.js";
import { createConductor } from "../../src/conversation/conductor.js";
import { createConversationLog } from "../../src/conversation/conversation-log.js";
import { createRecentEvents } from "../../src/memory/recent-events.js";

describe("asking", () => {
  function asking() {
    const said: string[] = [];
    const asks = createAsking({
      listeners: [],
      conductor: createConductor(),
      agents: { spoke: () => {} },
      conversation: createConversationLog(() => Date.now()),
      recent: createRecentEvents(),
      sayNow: async (text) => {
        said.push(text);
      },
      speakerFor: (deviceId) => deviceId,
      showTranscripts: false,
      nameOf: (deviceId) => deviceId,
      log: () => {},
    });
    return { asks, said };
  }

  const heard = (deviceId: string, transcript: string) =>
    ({ type: "user_said", deviceId, transcript, at: new Date().toISOString() }) as const;

  it("takes the next words said where it asked as the answer, and nothing said elsewhere", async () => {
    const { asks, said } = asking();
    const answer = asks.ask("Push to main?", {
      deviceId: "kitchen",
      from: "backend",
      timeoutMs: 60_000,
    });
    await vi.waitFor(() => expect(said).toEqual(["backend asks: Push to main?"]));
    expect(asks.answer(heard("office", "what's the weather"))).toBe(false);
    expect(asks.answer(heard("kitchen", "yes"))).toBe(true);
    await expect(answer).resolves.toBe("yes");
    expect(asks.answer(heard("kitchen", "and another thing"))).toBe(false);
  });

  it("gives a question still asked no answer when Varys stops", async () => {
    const { asks, said } = asking();
    const answer = asks.ask("Push to main?", { deviceId: "kitchen", timeoutMs: 60_000 });
    await vi.waitFor(() => expect(said).toHaveLength(1));
    asks.stop();
    await expect(answer).resolves.toBe("");
    await expect(asks.ask("Again?", { deviceId: "kitchen", timeoutMs: 60_000 })).resolves.toBe("");
  });
});
