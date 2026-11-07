import { describe, expect, it } from "vitest";
import type { CustomEvent } from "../../src/core/index.js";
import { soundEventNames, soundKind } from "../../src/core/sounds.js";
import { createSoundWatcher, parseSoundLabels, type TaggedSound } from "../../src/voice/sounds.js";

/** A tenth of a second of 16 kHz audio at a steady level (0 is silence). */
function chunk(level = 3000): Int16Array {
  return new Int16Array(1600).fill(level);
}

function harness(options: { listen?: string[]; speaking?: () => boolean } = {}) {
  let clock = 0;
  let tags: TaggedSound[] = [];
  let calls = 0;
  const events: CustomEvent[] = [];
  const watcher = createSoundWatcher({
    tagger: {
      tag: (samples) => {
        calls += 1;
        expect(samples.length).toBe(32_000);
        return tags;
      },
    },
    publish: (event) => events.push(event),
    now: () => clock,
    ...(options.listen === undefined ? {} : { listen: options.listen }),
    ...(options.speaking === undefined
      ? {}
      : { speaking: { isSpeaking: () => options.speaking?.() ?? false } }),
  });
  /** Feeds this many seconds of audio to a device, a tenth of a second at a time. */
  const hear = (seconds: number, level = 3000, deviceId = "home") => {
    for (let i = 0; i < seconds * 10; i += 1) {
      clock += 100;
      watcher.accept(deviceId, chunk(level));
    }
  };
  return {
    watcher,
    events,
    hear,
    sounds: (next: TaggedSound[]) => {
      tags = next;
    },
    calls: () => calls,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("sound watcher", () => {
  it("checks two seconds of audio once a second", () => {
    const { hear, calls } = harness();
    hear(1.9);
    expect(calls()).toBe(0);
    hear(0.1);
    expect(calls()).toBe(1);
    hear(3);
    expect(calls()).toBe(4);
  });

  it("publishes a short sound such as a doorbell the first time it is heard", () => {
    const { hear, sounds, events } = harness();
    hear(2);
    sounds([{ name: "Doorbell", prob: 0.72 }]);
    hear(1);
    expect(events).toEqual([
      {
        type: "custom",
        name: "doorbell",
        source: "microphone",
        deviceId: "home",
        data: "72% sure",
        at: new Date(3000).toISOString(),
      },
    ]);
  });

  it("stays quiet about the same sound for a minute after it fired", () => {
    const { hear, sounds, events, advance } = harness();
    sounds([{ name: "Ding-dong", prob: 0.6 }]);
    hear(5);
    expect(events).toHaveLength(1);
    advance(60_000);
    hear(1);
    expect(events).toHaveLength(2);
  });

  it("needs a sound that goes on, such as an alarm, in two of the last three checks", () => {
    const { hear, sounds, events } = harness();
    hear(2);
    sounds([{ name: "Smoke detector, smoke alarm", prob: 0.8 }]);
    hear(1);
    expect(events).toEqual([]);
    sounds([]);
    hear(1);
    expect(events).toEqual([]);
    sounds([{ name: "Fire alarm", prob: 0.5 }]);
    hear(1);
    expect(events.map((event) => event.name)).toEqual(["smoke_alarm"]);
  });

  it("ignores a sound below its threshold", () => {
    const { hear, sounds, events } = harness();
    sounds([{ name: "Doorbell", prob: 0.2 }]);
    hear(5);
    expect(events).toEqual([]);
  });

  it("doesn't run the model on a quiet room", () => {
    const { hear, sounds, calls, events } = harness();
    sounds([{ name: "Doorbell", prob: 0.9 }]);
    hear(5, 0);
    expect(calls()).toBe(0);
    expect(events).toEqual([]);
  });

  it("doesn't listen while Varys is speaking there, so it never hears itself", () => {
    let speaking = true;
    const { hear, sounds, calls, events } = harness({ speaking: () => speaking });
    sounds([{ name: "Doorbell", prob: 0.9 }]);
    hear(5);
    expect(calls()).toBe(0);
    speaking = false;
    hear(1);
    expect(events.map((event) => event.name)).toEqual(["doorbell"]);
  });

  it("only listens for the sounds it was asked to", () => {
    const { hear, sounds, events } = harness({ listen: ["smoke_alarm"] });
    sounds([{ name: "Doorbell", prob: 0.9 }]);
    hear(5);
    expect(events).toEqual([]);
  });

  it("keeps each device apart", () => {
    const { hear, sounds, events } = harness();
    sounds([{ name: "Knock", prob: 0.9 }]);
    hear(2, 3000, "home");
    hear(2, 3000, "garage");
    expect(events.map((event) => event.deviceId)).toEqual(["home", "garage"]);
  });

  it("says what the microphone hears now, in short words, until it goes stale", () => {
    const { watcher, hear, sounds, advance } = harness();
    sounds([
      { name: "Silence", prob: 0.9 },
      { name: "Music", prob: 0.4 },
      { name: "Male speech, man speaking", prob: 0.6 },
      { name: "Piano", prob: 0.1 },
    ]);
    hear(2);
    expect(watcher.hearing("home")).toEqual(["male speech", "music"]);
    advance(6000);
    expect(watcher.hearing("home")).toEqual([]);
    expect(watcher.hearing("garage")).toEqual([]);
  });

  it("forgets a device", () => {
    const { watcher, hear, sounds } = harness();
    sounds([{ name: "Music", prob: 0.9 }]);
    hear(2);
    watcher.forget("home");
    expect(watcher.hearing("home")).toEqual([]);
  });
});

describe("sound kinds", () => {
  it("name events the way routines can use them", () => {
    for (const name of soundEventNames) {
      expect(name).toMatch(/^[a-z][a-z0-9_-]{0,63}$/);
      expect(soundKind(name)?.labels.length).toBeGreaterThan(0);
    }
  });
});

describe("sound labels", () => {
  it("reads the model's label file, names with commas included", () => {
    const csv = [
      "index,mid,display_name",
      '0,/m/09x0r,"Speech"',
      '23,/m/0463cq4,"Baby cry, infant cry"',
      "",
    ].join("\n");
    expect(parseSoundLabels(csv)).toEqual(["Speech", "Baby cry, infant cry"]);
  });
});
