import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startSight } from "../../src/app/sight.js";
import { createEventBus } from "../../src/core/event-bus.js";
import type { VarysEvent } from "../../src/core/events.js";
import type { FrameSource, PersonDetection } from "../../src/core/providers.js";
import { parseVisionConfig } from "../../src/vision/config.js";
import { fakeFrameSource } from "../fakes.js";

// `startSight` puts the person detector behind every watched camera and turns what it sees
// into events. The detector needs a downloaded model, so a stand-in answers here; the rest is
// what `varys start` runs.

/** Waits for `check` to pass, however busy the computer is. */
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 10 });

/** A camera that sends a new frame for every check, as a live one does. */
function liveCamera(): FrameSource {
  let count = 0;
  return { latestFrame: async () => Uint8Array.from([0xff, 0xd8, count++ % 256]) };
}

describe("startSight", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-sight-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  /** Sight on a camera whose `detection` is told how many checks came before. */
  async function setUp(detection: (check: number) => PersonDetection, waitingFor: string[] = []) {
    let checks = 0;
    const bus = createEventBus();
    const events: VarysEvent[] = [];
    bus.subscribeAll((event) => {
      events.push(event);
    });
    const warnings: string[] = [];
    let closed = false;
    const sight = await startSight(
      {
        vision: parseVisionConfig({
          faces: { enabled: false },
          presence: { framesPerSecond: 10, enterFrames: 1 },
        }),
        home,
        configFile: join(home, "config.json"),
        frames: liveCamera(),
        places: { ids: () => [], onChange: () => () => {}, device: () => undefined },
        frameStats: () => undefined,
        bus,
        verbose: false,
        print: () => {},
        warn: (line) => warnings.push(line),
        app: () => ({
          log: () => {},
          record: () => {},
          nameOf: (deviceId) => deviceId,
          waitingFor: () => waitingFor,
        }),
        trace: () => {},
      },
      {
        loadPersonDetector: async () => ({
          detect: async () => detection(checks++),
          close: async () => {
            closed = true;
          },
        }),
      },
    );
    return { sight, events, warnings, closed: () => closed };
  }

  it("tells when someone comes into view of a watched camera, and stops when let go", async () => {
    const { sight, events, closed } = await setUp(() => ({ person: true, score: 0.9 }));
    expect(sight.seesPeople()).toBe(true);
    expect(sight.sees).toEqual(["person detection on"]);
    const listener = sight.listener;
    if (listener === undefined) throw new Error("no listener");
    const stop = listener.watch("hall-camera");
    await eventually(() =>
      expect(events.filter((event) => event.type === "person_entered")).toMatchObject([
        { deviceId: "hall-camera" },
      ]),
    );
    stop();
    listener.close?.();
    expect(closed()).toBe(true);
  });

  it("tells when a thing comes into view only while something waits for it", async () => {
    // The cat walks in once the camera's first few frames have settled what is always there.
    const cat = (check: number) => ({
      person: false,
      score: 0,
      objects: check < 5 ? [] : [{ name: "cat", scores: [0.9] }],
    });
    const waited = await setUp(cat, ["cat_appeared"]);
    const ignored = await setUp(cat, []);
    const stops = [waited, ignored].map(({ sight }) => sight.listener?.watch("hall-camera"));
    // Both see the cat; only the one something waits for says so.
    await eventually(() => {
      for (const { sight } of [waited, ignored]) {
        expect(sight.thingsInView("hall-camera")).toMatchObject([{ name: "cat" }]);
      }
    });
    expect(waited.events.filter((event) => event.type === "custom")).toMatchObject([
      { name: "cat_appeared", deviceId: "hall-camera" },
    ]);
    expect(ignored.events.filter((event) => event.type === "custom")).toEqual([]);
    for (const stop of stops) stop?.();
    waited.sight.listener?.close?.();
    ignored.sight.listener?.close?.();
  });

  it("says person detection is off when the detector can't load", async () => {
    // Without the stand-in, the model this computer doesn't have is missing.
    const bus = createEventBus();
    const warnings: string[] = [];
    const sight = await startSight({
      vision: parseVisionConfig({}),
      home,
      configFile: join(home, "config.json"),
      frames: fakeFrameSource(),
      places: { ids: () => [], onChange: () => () => {}, device: () => undefined },
      frameStats: () => undefined,
      bus,
      verbose: false,
      print: () => {},
      warn: (line) => warnings.push(line),
      app: () => undefined,
      trace: () => {},
    });
    expect(sight.seesPeople()).toBe(false);
    expect(sight.listener).toBeUndefined();
    expect(warnings).toEqual([expect.stringMatching(/^Person detection is off: /)]);
  });
});
