import { describe, expect, it } from "vitest";
import { lastTiming, readTimings } from "../../src/cli/trace-timing.js";

const trace = [
  "09:00:01  timing of the agent's answer, from when the user stopped: handed to the agent +0.5s, sound +3.0s",
  "09:00:05  timing of the live voice's reply, from when the user stopped: sound +0.8s",
  "09:01:02  timing of the agent's answer, from when the user stopped: handed to the agent +0.4s, words +2.0s",
].join("\n");

describe("timings in a trace", () => {
  it("gathers every reply's steps", () => {
    expect(readTimings(trace).get("the agent's answer")?.get("handed to the agent")).toEqual([
      0.5, 0.4,
    ]);
  });

  it("reads the last reply of one kind, only its own steps", () => {
    expect(lastTiming(trace, "the agent's answer")).toEqual(
      new Map([
        ["handed to the agent", 0.4],
        ["words", 2],
      ]),
    );
    expect(lastTiming("nothing timed", "the agent's answer")).toBeUndefined();
  });

  it("adds up older traces, which named Claude, with today's", () => {
    const older = [
      "08:00:01  timing of Claude's answer, from when the user stopped: handed to Claude +0.7s, sound +2.0s",
      "08:00:09  +9.9s the user's words, as handed on:",
      "08:00:13  +13.9s Claude's first words",
    ].join("\n");
    const timings = readTimings(`${older}\n${trace}`);
    expect(timings.get("the agent's answer")?.get("handed to the agent")).toEqual([0.7, 0.5, 0.4]);
    expect(timings.get("Claude's answer")).toBeUndefined();
    expect(timings.get("the agent's answer, from the hand-off")?.get("words")?.[0]).toBeCloseTo(4);
  });

  it("times today's first words from the hand-off", () => {
    const timings = readTimings(
      ["+1.5s the user's words, as handed on:", "+3.5s the agent's first words"].join("\n"),
    );
    expect(timings.get("the agent's answer, from the hand-off")?.get("words")).toEqual([2]);
  });
});
