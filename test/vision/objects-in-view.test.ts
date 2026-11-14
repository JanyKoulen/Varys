import { describe, expect, it } from "vitest";
import type { SeenObject } from "../../src/core/providers.js";
import { createObjectTracker } from "../../src/vision/objects-in-view.js";

const second = 1000;
const cat: SeenObject = { name: "cat", scores: [0.8] };
const twoCars: SeenObject = { name: "car", scores: [0.9, 0.7] };
const oneCar: SeenObject = { name: "car", scores: [0.9, 0.2] };

/** Feeds frames three a second from `start`, and returns every change and when it came. */
function feed(
  tracker: ReturnType<typeof createObjectTracker>,
  frames: readonly (readonly SeenObject[])[],
  start = 0,
) {
  return frames.flatMap((objects, index) => {
    const at = start + Math.round((index * second) / 3);
    return tracker.observe("desk", objects, at).map((change) => ({ ...change, at }));
  });
}

const repeat = <T>(times: number, value: T): T[] => new Array<T>(times).fill(value);

describe("createObjectTracker", () => {
  const options = { threshold: 0.5, goneAfterMs: 10 * second };

  it("says a thing appeared once most of the latest frames show it", () => {
    const tracker = createObjectTracker(options);
    const changes = feed(tracker, [...repeat(5, []), [cat], [], [cat], [cat], [cat]]);
    expect(changes).toEqual([{ name: "cat", change: "appeared", count: 1, score: 0.8, at: 2667 }]);
    expect(tracker.inView("desk")).toEqual([{ name: "cat", count: 1, since: 2667 }]);
  });

  it("ignores a stray frame and things under the bar", () => {
    const tracker = createObjectTracker(options);
    const faint: SeenObject = { name: "dog", scores: [0.4] };
    const changes = feed(tracker, [...repeat(5, []), [cat], [], [], [faint], [faint], [faint]]);
    expect(changes).toEqual([]);
    expect(tracker.inView("desk")).toEqual([]);
  });

  it("takes what is in view when a camera starts as already there", () => {
    const tracker = createObjectTracker(options);
    expect(feed(tracker, repeat(8, [cat]))).toEqual([]);
    expect(tracker.inView("desk").map((thing) => thing.name)).toEqual(["cat"]);
  });

  it("says a thing is gone only after no frame has shown it for a while", () => {
    const tracker = createObjectTracker(options);
    const changes = feed(tracker, [...repeat(5, [cat]), ...repeat(40, [])]);
    // The last frame with the cat was at 1333 ms; ten seconds later it's gone.
    expect(changes).toEqual([{ name: "cat", change: "gone", count: 0, score: 0, at: 11333 }]);
    expect(tracker.inView("desk")).toEqual([]);
  });

  it("doesn't make a thing hidden for a moment leave and come back", () => {
    const tracker = createObjectTracker(options);
    const changes = feed(tracker, [
      ...repeat(5, [cat]),
      // Someone walks in front of it for five seconds.
      ...repeat(15, []),
      ...repeat(10, [cat]),
    ]);
    expect(changes).toEqual([]);
  });

  it("says more appeared when another one joins those already there", () => {
    const tracker = createObjectTracker(options);
    const changes = feed(tracker, [...repeat(5, [oneCar]), ...repeat(5, [twoCars])]);
    expect(changes).toEqual([{ name: "car", change: "appeared", count: 2, score: 0.9, at: 2333 }]);
    expect(tracker.inView("desk")).toEqual([{ name: "car", count: 2, since: 1333 }]);
  });

  it("says it appeared again after it was gone", () => {
    const tracker = createObjectTracker(options);
    const changes = feed(tracker, [...repeat(5, [cat]), ...repeat(40, []), ...repeat(5, [cat])]);
    expect(changes.map((change) => change.change)).toEqual(["gone", "appeared"]);
  });

  it("forgets a camera without saying anything left", () => {
    const tracker = createObjectTracker(options);
    feed(tracker, repeat(5, [cat]));
    tracker.forget("desk");
    expect(tracker.inView("desk")).toEqual([]);
    // Back again, it settles first: the cat was already there.
    expect(feed(tracker, repeat(6, [cat]), 20 * second)).toEqual([]);
  });
});
