import { describe, expect, it } from "vitest";
import { lastTiming, readTimings } from "../../src/cli/trace-timing.js";

const trace = [
  "09:00:01  timing of Claude's answer, from when the user stopped: handed to Claude +0.5s, sound +3.0s",
  "09:00:05  timing of the live voice's reply, from when the user stopped: sound +0.8s",
  "09:01:02  timing of Claude's answer, from when the user stopped: handed to Claude +0.4s, words +2.0s",
].join("\n");

describe("timings in a trace", () => {
  it("gathers every reply's steps", () => {
    expect(readTimings(trace).get("Claude's answer")?.get("handed to Claude")).toEqual([0.5, 0.4]);
  });

  it("reads the last reply of one kind, only its own steps", () => {
    expect(lastTiming(trace, "Claude's answer")).toEqual(
      new Map([
        ["handed to Claude", 0.4],
        ["words", 2],
      ]),
    );
    expect(lastTiming("nothing timed", "Claude's answer")).toBeUndefined();
  });
});
