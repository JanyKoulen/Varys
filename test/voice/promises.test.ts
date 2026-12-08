import { describe, expect, it } from "vitest";
import { onlyListens, promisesWork } from "../../src/voice/live-conversation/promises.js";

describe("promisesWork", () => {
  it.each([
    "On it.",
    "Okay, getting that on.",
    "Sure thing. Sending that to your player.",
    "I hear you. Checking.",
    "Let me check.",
    "I’ll play it now.",
    "Yeah, I'm looking into it.",
  ])("hears a promise in %s", (reply) => {
    expect(promisesWork(reply)).toBe(true);
  });

  it.each([
    "Hey there.",
    "Yes?",
    "Yeah, okay.",
    "I'll be here.",
    "Should I get that on?",
    "You're welcome.",
    "",
  ])("hears none in %s", (reply) => {
    expect(promisesWork(reply)).toBe(false);
  });
});

describe("onlyListens", () => {
  it.each(["Mhm.", "Mm-hmm.", "Mmm.", "Yeah, yeah.", "Uh-huh", "I see.", "Hmmmm…", "Okay, go on."])(
    "hears only listening in %s",
    (reply) => {
      expect(onlyListens(reply)).toBe(true);
    },
  );

  it.each(["Hmm, what time is it?", "Yeah, I can do that.", "Mhm I think so", ""])(
    "hears more in %s",
    (reply) => {
      expect(onlyListens(reply)).toBe(false);
    },
  );

  it("turns down a long hum followed by words at once", () => {
    // Each "m" could start a new word, and with no pause needed between words this took
    // exponential time: seconds here, and minutes at 30 letters.
    const started = performance.now();
    expect(onlyListens(`H${"m".repeat(24)}, what time is it?`)).toBe(false);
    // Nor may a word be read two ways: "mm" as both "m…m" and "mm…".
    expect(onlyListens(`${"Mm-".repeat(24)} what time is it?`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
