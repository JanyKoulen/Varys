import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../../src/core/event-bus.js";
import type { VarysEvent } from "../../src/core/events.js";
import type { FrameSource, JpegBytes, PersonDetector } from "../../src/core/providers.js";
import { parseVisionConfig } from "../../src/vision/config.js";
import { createPresenceMonitor, presenceSettings } from "../../src/vision/monitor.js";
import type { PresenceEvent } from "../../src/vision/presence.js";

// Frames are opaque bytes to the monitor; the first byte says whether the fake detector sees a person.
let frameCounter = 0;
function frame(person: boolean): JpegBytes {
  frameCounter += 1;
  return Uint8Array.from([person ? 1 : 0, frameCounter & 0xff, frameCounter >> 8]);
}

const detector: PersonDetector = {
  async detect(bytes) {
    const person = bytes[0] === 1;
    return { person, score: person ? 0.9 : 0.1 };
  },
};

function harness(
  overrides: {
    frames?: FrameSource;
    presentIntervalMs?: number;
    closely?: (deviceId: string) => boolean;
  } = {},
) {
  let clock = 0;
  let current: JpegBytes | undefined;
  const events: PresenceEvent[] = [];
  const errors: unknown[] = [];
  const monitor = createPresenceMonitor({
    detector,
    frames: overrides.frames ?? {
      async latestFrame(deviceId) {
        if (current === undefined) throw new Error(`no frame from device ${deviceId}`);
        return current;
      },
    },
    publish: (event) => events.push(event),
    onError: (_deviceId, error) => errors.push(error),
    presence: { enterFrames: 2, leaveFrames: 2, leaveAfterMs: 2000 },
    intervalMs: 500,
    ...(overrides.presentIntervalMs === undefined
      ? {}
      : { presentIntervalMs: overrides.presentIntervalMs }),
    ...(overrides.closely === undefined ? {} : { closely: overrides.closely }),
    now: () => clock,
  });
  return {
    monitor,
    events,
    errors,
    show: (value: JpegBytes | undefined) => {
      current = value;
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("presence monitor", () => {
  it("publishes entered and left from successive checks", async () => {
    const h = harness();
    for (const person of [true, true, false, false, false, false, false]) {
      h.show(frame(person));
      await h.monitor.check("cam");
      h.advance(500);
    }
    expect(h.events.map((e) => [e.type, e.at])).toEqual([
      ["person_entered", new Date(500).toISOString()],
      ["person_left", new Date(2500).toISOString()],
    ]);
  });

  it("does not count the same frame twice", async () => {
    const h = harness();
    h.show(frame(true));
    await h.monitor.check("cam");
    await h.monitor.check("cam");
    expect(h.events).toEqual([]);
    h.show(frame(true));
    await h.monitor.check("cam");
    expect(h.events.map((e) => e.type)).toEqual(["person_entered"]);
  });

  it("passes each new frame on once, e.g. for the lights watcher", async () => {
    const seen: string[] = [];
    let current = frame(false);
    const monitor = createPresenceMonitor({
      detector,
      frames: { latestFrame: async () => current },
      publish: () => {},
      onError: () => {},
      onFrame: (deviceId) => seen.push(deviceId),
      presence: { enterFrames: 2, leaveFrames: 2, leaveAfterMs: 2000 },
      intervalMs: 500,
    });
    await monitor.check("cam");
    await monitor.check("cam");
    current = frame(false);
    await monitor.check("cam");
    expect(seen).toEqual(["cam", "cam"]);
  });

  it("fails the check when the camera has no frame yet", async () => {
    const h = harness();
    h.show(undefined);
    await expect(h.monitor.check("cam")).rejects.toThrow(/no frame/);
    expect(h.monitor.isPresent("cam")).toBe(false);
  });

  it("publishes events that the core event bus accepts", async () => {
    const bus = createEventBus();
    const received: VarysEvent[] = [];
    bus.subscribeAll((event) => {
      received.push(event);
    });
    const monitor = createPresenceMonitor({
      detector,
      frames: { latestFrame: async () => frame(true) },
      publish: (event) => bus.publish(event),
      onError: (_deviceId, error) => {
        throw error;
      },
      presence: { enterFrames: 1, leaveFrames: 1, leaveAfterMs: 1000 },
      intervalMs: 500,
    });
    await monitor.check("front-door");
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: "person_entered", deviceId: "front-door" });
  });

  describe("polling", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("checks each watched camera at the configured interval", async () => {
      const requested: string[] = [];
      const h = harness({
        frames: {
          async latestFrame(deviceId) {
            requested.push(deviceId);
            return frame(true);
          },
        },
      });
      h.monitor.watch("door");
      h.monitor.watch("door");
      await vi.advanceTimersByTimeAsync(1100);
      expect(requested).toEqual(["door", "door", "door"]);
      expect(h.events.map((e) => [e.type, e.deviceId])).toEqual([["person_entered", "door"]]);

      h.monitor.unwatch("door");
      await vi.advanceTimersByTimeAsync(2000);
      expect(requested).toHaveLength(3);
      expect(h.monitor.isPresent("door")).toBe(false);
      expect(h.events).toHaveLength(1);
    });

    it("checks once a second while someone stays in view, and fully again once a check misses them", async () => {
      let person = true;
      const times: number[] = [];
      const h = harness({
        presentIntervalMs: 1000,
        frames: {
          async latestFrame() {
            times.push(Date.now());
            return frame(person);
          },
        },
      });
      const start = Date.now();
      h.monitor.watch("desk");
      // Entering takes two checks at the full rate; from there, one a second.
      await vi.advanceTimersByTimeAsync(3100);
      expect(times.map((at) => at - start)).toEqual([0, 500, 1500, 2500]);
      person = false;
      await vi.advanceTimersByTimeAsync(2000);
      expect(times.map((at) => at - start)).toEqual([0, 500, 1500, 2500, 3500, 4000, 4500, 5000]);
      h.monitor.close();
    });

    it("keeps the full rate on a camera watched closely, such as for a face lesson", async () => {
      let calls = 0;
      const h = harness({
        presentIntervalMs: 1000,
        closely: () => true,
        frames: {
          async latestFrame() {
            calls += 1;
            return frame(true);
          },
        },
      });
      h.monitor.watch("desk");
      await vi.advanceTimersByTimeAsync(2100);
      expect(calls).toBe(5);
      h.monitor.close();
    });

    it("reports errors and keeps polling", async () => {
      let calls = 0;
      const h = harness({
        frames: {
          async latestFrame() {
            calls += 1;
            if (calls === 1) throw new Error("camera unavailable");
            return frame(false);
          },
        },
      });
      h.monitor.watch("cam");
      await vi.advanceTimersByTimeAsync(600);
      expect(h.errors).toHaveLength(1);
      expect(calls).toBe(2);
      h.monitor.close();
      await vi.advanceTimersByTimeAsync(2000);
      expect(calls).toBe(2);
    });

    it("drops a result that arrives after the camera was unwatched", async () => {
      let release: (value: JpegBytes) => void = () => {};
      const h = harness({
        frames: {
          latestFrame: () =>
            new Promise<JpegBytes>((resolve) => {
              release = resolve;
            }),
        },
      });
      h.monitor.watch("cam");
      await vi.advanceTimersByTimeAsync(0);
      h.monitor.unwatch("cam");
      release(frame(true));
      await vi.advanceTimersByTimeAsync(1000);
      expect(h.events).toEqual([]);
      expect(h.errors).toEqual([]);
    });
  });
});

describe("presenceSettings", () => {
  it("never checks someone in view more often than the config asks", () => {
    const slow = parseVisionConfig({ presence: { framesPerSecond: 0.5 } }).presence;
    expect(presenceSettings(slow).presentIntervalMs).toBe(2000);
  });

  it("turns the config into monitor timings", () => {
    expect(presenceSettings(parseVisionConfig({}).presence)).toEqual({
      intervalMs: 333,
      presentIntervalMs: 1000,
      presence: { enterFrames: 3, leaveFrames: 3, leaveAfterMs: 10_000 },
    });
  });
});

describe("presence monitor detection hook", () => {
  it("reports each new frame's detection, but not a repeated frame", async () => {
    const seen: [string, number][] = [];
    let current = frame(true);
    const monitor = createPresenceMonitor({
      detector,
      frames: { latestFrame: async () => current },
      publish: () => {},
      onError: () => {},
      onDetection: (deviceId, detection) => seen.push([deviceId, detection.score]),
      presence: { enterFrames: 2, leaveFrames: 2, leaveAfterMs: 2000 },
      intervalMs: 500,
    });
    await monitor.check("phone");
    await monitor.check("phone");
    current = frame(false);
    await monitor.check("phone");
    expect(seen).toEqual([
      ["phone", 0.9],
      ["phone", 0.1],
    ]);
    monitor.close();
  });
});
