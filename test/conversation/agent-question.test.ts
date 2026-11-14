import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askInConversation, type QuestionParts } from "../../src/conversation/agent-question.js";
import type { LiveTranscript } from "../../src/conversation/live-voice-parts.js";
import type { HeardUser } from "../../src/voice/hearing.js";
import { type FakeSpeech, fakeSpeech } from "./speech-fixture.js";

function setup(overrides: { speaking?: boolean; user?: HeardUser } = {}) {
  const state = { speaking: overrides.speaking ?? false };
  const handlers = new Set<(update: LiveTranscript) => void>();
  const asked: FakeSpeech[] = [];
  const details: string[] = [];
  const controller = new AbortController();
  let endConversation = () => {};
  const ended = new Promise<void>((resolve) => {
    endConversation = resolve;
  });
  const parts: QuestionParts = {
    question: "Should I push it?",
    signal: controller.signal,
    open: () => true,
    speaking: () => state.speaking,
    say: (text) => {
      const speech = fakeSpeech();
      speech.end(text);
      asked.push(speech);
      return speech;
    },
    onTranscript: (handler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    ended,
    saidByUser: () => overrides.user,
    detail: (line) => details.push(line),
    now: Date.now,
  };
  let answer: string | undefined | null = null;
  const asking = askInConversation(parts).then((said) => {
    answer = said;
  });
  return {
    state,
    asked,
    details,
    asking,
    answer: () => answer,
    abort: () => controller.abort(),
    endConversation,
    user: (text: string) => {
      for (const handler of [...handlers]) handler({ speaker: "user", text });
    },
    liveVoice: (text: string) => {
      for (const handler of [...handlers]) handler({ speaker: "assistant", text });
    },
  };
}

describe("asking the user an agent's question in a conversation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks once Varys has finished what it is saying", async () => {
    const asking = setup({ speaking: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(asking.asked).toEqual([]);
    asking.state.speaking = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(asking.asked.map((speech) => speech.text)).toEqual(["Should I push it?"]);
  });

  it("takes what the user says once it is asked, until they pause", async () => {
    const asking = setup();
    await vi.advanceTimersByTimeAsync(0);
    asking.asked[0]?.finish();
    await vi.advanceTimersByTimeAsync(0);
    asking.user("Yes, ");
    await vi.advanceTimersByTimeAsync(1000);
    asking.user("push it.");
    await vi.advanceTimersByTimeAsync(1000);
    expect(asking.answer()).toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(asking.answer()).toBe("Yes, push it.");
  });

  it("doesn't take words said before the question plays for the answer", async () => {
    const asking = setup();
    await vi.advanceTimersByTimeAsync(0);
    asking.user("hmm, let me think");
    asking.state.speaking = true;
    await vi.advanceTimersByTimeAsync(100);
    asking.user("No.");
    await vi.advanceTimersByTimeAsync(1500);
    expect(asking.answer()).toBe("No.");
  });

  it("ends the answer as soon as the live voice replies to it", async () => {
    const asking = setup();
    await vi.advanceTimersByTimeAsync(0);
    asking.asked[0]?.finish();
    await vi.advanceTimersByTimeAsync(0);
    asking.liveVoice("Hm?");
    asking.user("Yes.");
    asking.liveVoice("On it.");
    await vi.advanceTimersByTimeAsync(0);
    expect(asking.answer()).toBe("Yes.");
  });

  it("doesn't take a TV saying yes for the user's answer", async () => {
    const asking = setup({ user: { heard: false, why: "it was in another voice" } });
    await vi.advanceTimersByTimeAsync(0);
    asking.asked[0]?.finish();
    await vi.advanceTimersByTimeAsync(0);
    asking.user("Yes.");
    await vi.advanceTimersByTimeAsync(1500);
    expect(asking.answer()).toBe("");
    expect(asking.details).toEqual([
      `stayed quiet about "Yes." as the answer: it was in another voice`,
    ]);
  });

  it("gives up with no answer once the request stops or the conversation ends", async () => {
    const stopped = setup();
    await vi.advanceTimersByTimeAsync(0);
    stopped.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped.answer()).toBe("");

    const ended = setup();
    await vi.advanceTimersByTimeAsync(0);
    ended.endConversation();
    await vi.advanceTimersByTimeAsync(0);
    expect(ended.answer()).toBe("");
  });

  it("leaves the question to be asked another way if Varys never stops talking", async () => {
    const asking = setup({ speaking: true });
    await vi.advanceTimersByTimeAsync(60_100);
    expect(asking.asked).toEqual([]);
    expect(asking.answer()).toBeUndefined();
  });
});
