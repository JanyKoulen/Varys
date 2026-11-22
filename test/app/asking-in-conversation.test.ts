import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAsking } from "../../src/app/asking.js";
import { askInConversation } from "../../src/conversation/agent-question.js";
import { createConductor } from "../../src/conversation/conductor.js";
import { createConversationLog } from "../../src/conversation/conversation-log.js";
import type { LiveTranscript } from "../../src/conversation/live-voice-parts.js";
import { defined } from "../../src/core/defined.js";
import { createRecentEvents } from "../../src/memory/recent-events.js";
import { fakeSpeech } from "../conversation/speech-fixture.js";

// A question asked in an open conversation: the conversation first finishes what it is saying,
// for up to a minute, and only then asks.

describe("a question asked in a conversation that is still talking", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    const state = { speaking: true };
    const handlers = new Set<(update: LiveTranscript) => void>();
    const askedInConversation: string[] = [];
    const saidAloud: string[] = [];
    const asks = createAsking({
      listeners: [
        {
          ask: (_deviceId, question, signal, asked) =>
            askInConversation({
              question,
              signal,
              open: () => true,
              speaking: () => state.speaking,
              say: (text) => {
                askedInConversation.push(text);
                const speech = fakeSpeech();
                speech.end(text);
                speech.finish();
                return speech;
              },
              onTranscript: (handler) => {
                handlers.add(handler);
                return () => handlers.delete(handler);
              },
              ended: new Promise(() => {}),
              saidByUser: () => undefined,
              detail: () => {},
              now: Date.now,
              ...defined({ asked }),
            }),
        },
      ],
      conductor: createConductor(),
      agents: { spoke: () => {} },
      conversation: createConversationLog(() => Date.now()),
      recent: createRecentEvents(),
      sayNow: async (text) => {
        saidAloud.push(text);
      },
      speakerFor: (deviceId) => deviceId,
      showTranscripts: false,
      nameOf: (deviceId) => deviceId,
      log: () => {},
    });
    let answer: string | undefined;
    void asks.ask("Allow?", { deviceId: "kitchen", timeoutMs: 30_000 }).then((text) => {
      answer = text;
    });
    return {
      state,
      askedInConversation,
      saidAloud,
      answer: () => answer,
      user: (text: string) => {
        for (const handler of [...handlers]) handler({ speaker: "user", text });
      },
    };
  }

  it("gives the user the whole time to answer once the question is said", async () => {
    const t = setup();
    // Varys finishes a long answer, then asks.
    await vi.advanceTimersByTimeAsync(35_000);
    t.state.speaking = false;
    await vi.advanceTimersByTimeAsync(200);
    expect(t.askedInConversation).toEqual(["Allow?"]);

    await vi.advanceTimersByTimeAsync(25_000);
    t.user("yes");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.answer()).toBe("yes");
  });

  it("asks aloud instead when the conversation never stops talking", async () => {
    const t = setup();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(t.askedInConversation).toEqual([]);
    expect(t.saidAloud).toEqual(["Allow?"]);
    expect(t.answer()).toBeUndefined();
  });
});
