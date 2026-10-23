import { describe, expect, it } from "vitest";
import { withoutWakePhrase } from "../../src/voice/wake-phrase.js";

describe("withoutWakePhrase", () => {
  it.each([
    ["Hey Varys, create a GitHub issue.", "create a GitHub issue."],
    [
      "Hey Veries, create a GitHub issue about the login bug.",
      "create a GitHub issue about the login bug.",
    ],
    ["hey varis what's on my calendar", "what's on my calendar"],
    ["Varys, play some music.", "play some music."],
    ["Okay, thanks. Hey Varys, open my email.", "open my email."],
    ["Hey Very's, create a GitHub issue.", "create a GitHub issue."],
    ["Pay varies.", ""],
    ["Hey Varys.", ""],
    ["Hey.", ""],
    ["Create an issue about various bugs.", "Create an issue about various bugs."],
    ["What time is it?", "What time is it?"],
  ])("%s", (input, expected) => {
    expect(withoutWakePhrase(input)).toBe(expected);
  });
});
