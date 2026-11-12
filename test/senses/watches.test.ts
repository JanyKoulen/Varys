import { describe, expect, it } from "vitest";
import type { VarysEvent } from "../../src/core/events.js";
import {
  createWatches,
  eventName,
  maxWatches,
  watchEventProblem,
  watchMessage,
} from "../../src/senses/watches.js";

const at = new Date(0).toISOString();
const doorbell = (deviceId = "home"): VarysEvent => ({
  type: "custom",
  name: "doorbell",
  source: "microphone",
  deviceId,
  data: "80% sure",
  at,
});

function harness() {
  let clock = 0;
  let ids = 0;
  const watches = createWatches({ now: () => clock, newId: () => `w${++ids}` });
  return { watches, advance: (ms: number) => (clock += ms) };
}

describe("watches", () => {
  it("fires once for the event it waits for", () => {
    const { watches } = harness();
    watches.add({ event: "doorbell", say: "Door!", by: "Claude", withinMs: 3_600_000 });
    expect(watches.fire({ type: "person_entered", deviceId: "home", at })).toEqual([]);
    expect(watches.fire(doorbell()).map((watch) => watch.say)).toEqual(["Door!"]);
    expect(watches.fire(doorbell())).toEqual([]);
    expect(watches.list()).toEqual([]);
  });

  it("waits for someone coming in or leaving too", () => {
    const { watches } = harness();
    watches.add({ event: "person_entered", say: "Welcome", by: "a script", withinMs: 60_000 });
    expect(watches.fire({ type: "person_entered", deviceId: "home", at })).toHaveLength(1);
  });

  it("only counts the place it was asked about", () => {
    const { watches } = harness();
    watches.add({ event: "doorbell", place: "home", say: "Door!", by: "Claude", withinMs: 60_000 });
    expect(watches.fire(doorbell("garage"))).toEqual([]);
    expect(watches.fire(doorbell("home"))).toHaveLength(1);
  });

  it("drops a watch after its time, and keeps waits between a minute and a day", () => {
    const { watches, advance } = harness();
    const short = watches.add({ event: "doorbell", say: "a", by: "x", withinMs: 1 });
    expect(short.until).toBe(60_000);
    const long = watches.add({ event: "knock", say: "b", by: "x", withinMs: 10 * 86_400_000 });
    expect(long.until).toBe(86_400_000);
    advance(60_000);
    expect(watches.fire(doorbell())).toEqual([]);
    expect(watches.list().map((watch) => watch.event)).toEqual(["knock"]);
  });

  it("refuses a wait that would do nothing, a bad name, or too many", () => {
    const { watches } = harness();
    expect(() => watches.add({ event: "doorbell", by: "x", withinMs: 60_000 })).toThrow(
      "Nothing would happen",
    );
    expect(() => watches.add({ event: "Door", say: "a", by: "x", withinMs: 60_000 })).toThrow();
    for (let i = 0; i < maxWatches; i += 1) {
      watches.add({ event: "doorbell", say: "a", by: "x", withinMs: 60_000 });
    }
    expect(() => watches.add({ event: "knock", say: "a", by: "x", withinMs: 60_000 })).toThrow(
      `${maxWatches}`,
    );
  });

  it("can be cancelled", () => {
    const { watches } = harness();
    const watch = watches.add({ event: "doorbell", say: "a", by: "x", withinMs: 60_000 });
    expect(watches.cancel(watch.id)).toBe(true);
    expect(watches.cancel(watch.id)).toBe(false);
    expect(watches.list()).toEqual([]);
  });

  it("names events and checks names", () => {
    expect(eventName(doorbell())).toBe("doorbell");
    expect(eventName({ type: "person_left", deviceId: "home", at })).toBe("person_left");
    expect(eventName({ type: "schedule_tick", routine: "x", at })).toBeUndefined();
    expect(watchEventProblem("person_entered")).toBeUndefined();
    expect(watchEventProblem("lights_on")).toBeUndefined();
    expect(watchEventProblem("user_said")).toBeDefined();
  });

  it("tells a session it is Varys, what happened and what was already said", () => {
    const message = watchMessage(
      { id: "w1", event: "doorbell", say: "Door!", by: "Claude", until: 0 },
      "heard a doorbell (doorbell on Home, 80% sure)",
      "14:02",
    );
    expect(message).toContain("This is Varys, not the user");
    expect(message).toContain("at 14:02: heard a doorbell");
    expect(message).toContain('already said "Door!"');
  });
});
