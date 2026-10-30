import { describe, expect, it } from "vitest";
import { promisesWork } from "../../src/voice/live-conversation/promises.js";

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
