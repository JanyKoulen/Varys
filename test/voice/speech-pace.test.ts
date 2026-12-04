import { describe, expect, it } from "vitest";
import { createSpeechPace, type PacedSentence } from "../../src/voice/speech-pace.js";

/** A voice on a busy computer: 0.6 s of making per second of audio, one sentence at a time. */
function slowPace() {
  const pace = createSpeechPace();
  pace.learn(40, 2.6, 1560);
  return pace;
}

describe("createSpeechPace", () => {
  it("starts at once until it has heard the voice", () => {
    const pace = createSpeechPace();
    const sentences: PacedSentence[] = [
      { chars: 6, askedAt: 0, firstAt: 400, doneAt: 400, seconds: 0.5 },
      { chars: 60, askedAt: 0, seconds: 0 },
    ];
    expect(pace.startAt(sentences, 400)).toBe(400);
  });

  it("starts a fast voice at once", () => {
    const pace = createSpeechPace();
    // A cloud voice: its first audio comes 300 ms after it is asked, whatever the length.
    pace.learn(50, 3.2, 300);
    pace.learn(20, 1.3, 300);
    const sentences: PacedSentence[] = [
      { chars: 6, askedAt: 0, firstAt: 300, seconds: 0.2 },
      { chars: 60, askedAt: 0, seconds: 0 },
    ];
    expect(pace.startAt(sentences, 300)).toBe(300);
  });

  it("holds a short opening sentence while a slow voice makes a long one after it", () => {
    const pace = slowPace();
    // "Sorry, you got cut off." is in; the 3 s sentence after it was asked for at once.
    const sentences: PacedSentence[] = [
      { chars: 23, askedAt: 0, firstAt: 1000, doneAt: 1000, seconds: 1.7 },
      { chars: 61, askedAt: 0, seconds: 0 },
    ];
    const start = pace.startAt(sentences, 1000);
    // Made from 1000 ms at 0.6 s a second, it is in by about 3400 ms: 1.7 s of the first
    // sentence and a pause of 250 ms before it mean starting at about 1450 ms.
    expect(start).toBeGreaterThan(1300);
    expect(start).toBeLessThan(1600);
  });

  it("counts a sentence still waiting its turn as made right after the one before", () => {
    const pace = slowPace();
    const sentences: PacedSentence[] = [
      { chars: 6, askedAt: 0, firstAt: 640, doneAt: 640, seconds: 0.68 },
      { chars: 16, askedAt: 0, seconds: 0 },
      { chars: 61, seconds: 0 },
    ];
    const start = pace.startAt(sentences, 640);
    // Played from `start`, each sentence is made, one after another, before its turn.
    const seconds = sentences.map((s) => (s.doneAt === undefined ? s.chars * 0.065 : s.seconds));
    let made = 640;
    let turn = start + 680;
    for (const index of [1, 2]) {
      made = Math.max(made, sentences[index]?.askedAt ?? made) + 600 * (seconds[index] ?? 0);
      expect(made).toBeLessThanOrEqual(turn + 250);
      turn += 1000 * (seconds[index] ?? 0);
    }
  });

  it("starts once the rest is in", () => {
    const pace = slowPace();
    const sentences: PacedSentence[] = [
      { chars: 23, askedAt: 0, firstAt: 1000, doneAt: 1000, seconds: 1.7 },
      { chars: 61, askedAt: 0, firstAt: 2800, doneAt: 2800, seconds: 3 },
    ];
    expect(pace.startAt(sentences, 2800)).toBe(2800);
  });
});
