import { describe, expect, it, vi } from "vitest";
import { createAsking } from "../../src/app/asking.js";
import { createConductor } from "../../src/conversation/conductor.js";
import { createConversationLog } from "../../src/conversation/conversation-log.js";
import type { DeviceListener } from "../../src/core/providers.js";
import { createRecentEvents } from "../../src/memory/recent-events.js";

describe("asking", () => {
  function asking(listeners: Pick<DeviceListener, "ask" | "yourVoice">[] = []) {
    const said: string[] = [];
    const logged: string[] = [];
    const asks = createAsking({
      listeners,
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
      log: (line) => logged.push(line),
    });
    return { asks, said, logged };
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

  describe("an answer that must be in the user's voice", () => {
    const voice = (you: boolean | undefined) => ({
      yourVoice: () =>
        you === undefined
          ? undefined
          : { you, why: you ? "it was in your voice" : "it wasn't your voice, like a TV" },
    });

    it("is no answer in another voice, and says why", async () => {
      const { asks, said, logged } = asking([voice(false)]);
      const answer = asks.ask("Allow?", { deviceId: "den", yours: true, timeoutMs: 60_000 });
      await vi.waitFor(() => expect(said).toHaveLength(1));
      asks.answer(heard("den", "yes"));
      await expect(answer).resolves.toBe("");
      expect(logged).toContain(
        `heard "yes" on den, but it wasn't your voice, like a TV, so it doesn't count`,
      );
    });

    it("counts in the user's voice, or where Varys can't tell", async () => {
      for (const you of [true, undefined]) {
        const { asks, said } = asking([voice(you)]);
        const answer = asks.ask("Allow?", { deviceId: "den", yours: true, timeoutMs: 60_000 });
        await vi.waitFor(() => expect(said).toHaveLength(1));
        asks.answer(heard("den", "yes"));
        await expect(answer).resolves.toBe("yes");
      }
    });

    it("isn't asked of other questions", async () => {
      const { asks, said } = asking([voice(false)]);
      const answer = asks.ask("Which one?", { deviceId: "den", timeoutMs: 60_000 });
      await vi.waitFor(() => expect(said).toHaveLength(1));
      asks.answer(heard("den", "the red one"));
      await expect(answer).resolves.toBe("the red one");
    });
  });
});
