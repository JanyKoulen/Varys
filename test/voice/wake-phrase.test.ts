import { describe, expect, it } from "vitest";
import { withoutName, withoutWakePhrase } from "../../src/voice/wake-phrase.js";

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

describe("withoutName", () => {
  it.each([
    ["Hey Varys, yes please.", "yes please."],
    ["Varys, no.", "no."],
    ["Hey Varys.", ""],
    ["Okay, very good.", "Okay, very good."],
    ["Okay, validate it first.", "Okay, validate it first."],
    ["Okay.", "Okay."],
    // An answer said to the name keeps its words, before the name or after it.
    ["Yes, Varys.", "Yes."],
    ["Go ahead, Varys!", "Go ahead!"],
    ["No, Varys", "No"],
    ["I work on Varys.", "I work on Varys."],
    ["Varys, okay.", "okay."],
    ["Um, hey Varys, yes.", "yes."],
    // A greeting with the name only calls Varys.
    ["Okay, Varys.", ""],
    ["Varys?", ""],
    ["Yes, the various ones.", "Yes, the various ones."],
  ])("%s", (input, expected) => {
    expect(withoutName(input)).toBe(expected);
  });
});
