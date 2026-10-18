import { describe, expect, it } from "vitest";
import { createPresenceTracker, type PresenceEvent } from "../../src/vision/presence.js";

const options = { enterFrames: 3, leaveFrames: 3, leaveAfterMs: 10_000 };

/** Feeds one observation per entry, 500 ms apart, and returns the events with their frame index. */
function run(pattern: string, deviceId = "desk-camera") {
  const tracker = createPresenceTracker(options);
  const events: Array<{ index: number; event: PresenceEvent }> = [];
  [...pattern].forEach((symbol, index) => {
    const event = tracker.observe(deviceId, symbol === "P", index * 500);
    if (event !== undefined) events.push({ index, event });
  });
  return { tracker, events };
}

describe("presence tracker", () => {
  it("enters after the configured number of consecutive person frames", () => {
    const { events } = run("..PPP");
    expect(events).toEqual([
      {
        index: 4,
        event: {
          type: "person_entered",
          deviceId: "desk-camera",
          at: new Date(2000).toISOString(),
        },
      },
    ]);
  });

  it("ignores flickering detections that never reach the streak", () => {
    expect(run("PP.PP.P.PP.").events).toEqual([]);
  });

  it("stays present through short gaps", () => {
    // Gaps of up to 9.5 s between person frames.
    const pattern = `PPP${".".repeat(19)}P${".".repeat(10)}P`;
    const { events, tracker } = run(pattern);
    expect(events.map((e) => e.event.type)).toEqual(["person_entered"]);
    expect(tracker.isPresent("desk-camera")).toBe(true);
  });

  it("leaves once the room has looked empty long enough", () => {
    // Last person frame at index 2 (1 s); 10 s later is index 22.
    const { events } = run(`PPP${".".repeat(25)}`);
    expect(events.map((e) => [e.event.type, e.index])).toEqual([
      ["person_entered", 2],
      ["person_left", 22],
    ]);
  });

  it("needs several empty frames even after a long silence", () => {
    const tracker = createPresenceTracker(options);
    for (const t of [0, 100, 200]) tracker.observe("cam", true, t);
    expect(tracker.observe("cam", false, 60_000)).toBeUndefined();
    expect(tracker.observe("cam", false, 60_500)).toBeUndefined();
    expect(tracker.observe("cam", false, 61_000)?.type).toBe("person_left");
  });

  it("can enter again after leaving", () => {
    const { events } = run(`PPP${".".repeat(21)}PPP`);
    expect(events.map((e) => e.event.type)).toEqual([
      "person_entered",
      "person_left",
      "person_entered",
    ]);
  });

  it("tracks cameras independently", () => {
    const tracker = createPresenceTracker(options);
    for (const t of [0, 500, 1000]) {
      tracker.observe("door", true, t);
      tracker.observe("desk", false, t);
    }
    expect(tracker.isPresent("door")).toBe(true);
    expect(tracker.isPresent("desk")).toBe(false);
  });

  it("forgets a camera without emitting an event", () => {
    const { tracker } = run("PPP");
    tracker.forget("desk-camera");
    expect(tracker.isPresent("desk-camera")).toBe(false);
    expect(tracker.observe("desk-camera", true, 5000)).toBeUndefined();
  });
});
