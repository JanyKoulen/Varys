import { describe, expect, it } from "vitest";
import type { CustomEvent } from "../../src/core/events.js";
import { encodeJpeg } from "../../src/vision/image.js";
import { brightness, createLightWatcher, lightsCameOn } from "../../src/vision/lights.js";

function grey(level: number, width = 32, height = 24): Uint8Array {
  return encodeJpeg({ width, height, data: new Uint8Array(width * height * 3).fill(level) }, 90);
}

function harness() {
  let clock = 0;
  const events: CustomEvent[] = [];
  const watcher = createLightWatcher({ publish: (event) => events.push(event), now: () => clock });
  /** Shows one frame a second later than the last. */
  const show = (level: number, deviceId = "desk") => {
    clock += 1000;
    watcher.check(deviceId, grey(level));
  };
  return { watcher, events, show, advance: (ms: number) => (clock += ms) };
}

describe("lights watcher", () => {
  it("measures brightness from 0 to 255", () => {
    const data = new Uint8Array(4 * 3).fill(200);
    expect(brightness({ width: 2, height: 2, data })).toBeCloseTo(200, 0);
  });

  it("only counts a big jump out of a dark room", () => {
    expect(lightsCameOn(10, 120)).toBe(true);
    expect(lightsCameOn(50, 95)).toBe(true);
    expect(lightsCameOn(10, 30)).toBe(false);
    expect(lightsCameOn(100, 200)).toBe(false);
  });

  it("publishes lights_on when a dark picture turns bright", () => {
    const { events, show } = harness();
    show(15);
    show(15);
    show(140);
    expect(events).toEqual([
      expect.objectContaining({
        type: "custom",
        name: "lights_on",
        deviceId: "desk",
        source: "camera",
      }),
    ]);
  });

  it("counts a jump spread over a few seconds of auto-exposure", () => {
    const { events, show } = harness();
    show(10);
    show(35);
    show(70);
    expect(events).toHaveLength(1);
  });

  it("stays quiet in a lit room, on the first frame, and for flicker", () => {
    const { events, show, advance } = harness();
    show(150);
    show(180);
    expect(events).toEqual([]);
    show(10);
    show(150);
    show(10);
    show(150);
    expect(events).toHaveLength(1);
    advance(60_000);
    show(10);
    show(150);
    expect(events).toHaveLength(2);
  });

  it("skips frames in between checks and forgets a camera that went away", () => {
    const { watcher, events, show } = harness();
    show(10);
    // Same instant: not checked.
    watcher.check("desk", grey(200));
    watcher.forget("desk");
    show(200);
    expect(events).toEqual([]);
  });

  it("takes a brightness the detector already measured", () => {
    const { watcher, events, advance } = harness();
    advance(1000);
    watcher.observe("desk", 12);
    // Same instant: not checked.
    watcher.observe("desk", 200);
    advance(1000);
    watcher.observe("desk", 150);
    expect(events).toEqual([expect.objectContaining({ name: "lights_on", deviceId: "desk" })]);
  });

  it("ignores frames it can't decode", () => {
    const { watcher, events } = harness();
    watcher.check("desk", new Uint8Array([1, 2, 3]));
    expect(events).toEqual([]);
  });
});
