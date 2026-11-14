import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { type GuardedProcess, guardProcess } from "../../src/core/last-resort.js";

/** A process that records its exit instead of exiting. */
function fakeProcess() {
  const events = new EventEmitter();
  const exits: number[] = [];
  const target: GuardedProcess = {
    on: (event, listener) => events.on(event, listener),
    off: (event, listener) => events.off(event, listener),
    exit: ((code: number) => {
      exits.push(code);
    }) as GuardedProcess["exit"],
  };
  return { events, exits, target };
}

describe("guardProcess", () => {
  it("writes down a promise that failed unwatched and keeps running", () => {
    const { events, exits, target } = fakeProcess();
    const lines: string[] = [];
    guardProcess({ log: (line) => lines.push(line), process: target });

    events.emit("unhandledRejection", new Error("speaker went away"));

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Varys keeps running");
    expect(lines[0]).toContain("speaker went away");
    expect(exits).toEqual([]);
  });

  it("writes the same failure again only after a minute", () => {
    const { events, target } = fakeProcess();
    const lines: string[] = [];
    let now = 0;
    guardProcess({ log: (line) => lines.push(line), process: target, now: () => now });

    events.emit("unhandledRejection", "the same");
    now = 30_000;
    events.emit("unhandledRejection", "the same");
    events.emit("unhandledRejection", "another");
    now = 61_000;
    events.emit("unhandledRejection", "the same");

    expect(lines.map((line) => line.split(": ").at(-1))).toEqual([
      "the same",
      "another",
      "the same",
    ]);
  });

  it("writes down an exception nothing caught and stops", () => {
    const { events, exits, target } = fakeProcess();
    const lines: string[] = [];
    guardProcess({ log: (line) => lines.push(line), process: target });

    events.emit("uncaughtException", new TypeError("cannot read x"));

    expect(lines[0]).toContain(
      "Varys stopped on an error nothing caught: TypeError: cannot read x",
    );
    expect(exits).toEqual([1]);
  });

  it("takes the guard away again", () => {
    const { events, target } = fakeProcess();
    const unguard = guardProcess({ log: () => {}, process: target });
    expect(events.listenerCount("unhandledRejection")).toBe(1);
    unguard();
    expect(events.listenerCount("unhandledRejection")).toBe(0);
    expect(events.listenerCount("uncaughtException")).toBe(0);
  });
});
