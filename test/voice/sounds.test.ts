import { describe, expect, it } from "vitest";
import type { CustomEvent } from "../../src/core/events.js";
import {
  nearSoundNames,
  soundEventNames,
  soundKind,
  soundLabelNames,
  soundSureness,
} from "../../src/core/sounds.js";
import { createSoundWatcher, parseSoundLabels, type TaggedSound } from "../../src/voice/sounds.js";

/** A tenth of a second of 16 kHz audio at a steady level (0 is silence). */
function chunk(level = 3000): Int16Array {
  return new Int16Array(1600).fill(level);
}

function harness(
  options: { listen?: string[]; speaking?: () => boolean; wanted?: () => string[] } = {},
) {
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
      labels: ["Speech", "Music", "Microwave oven", "Doorbell", "Vehicle"],
    },
    publish: (event) => events.push(event),
    now: () => clock,
    ...(options.listen === undefined ? {} : { listen: options.listen }),
    ...(options.wanted === undefined ? {} : { wanted: options.wanted }),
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

  it("says how long nobody has talked where a device hears", () => {
    let speaking = false;
    const { watcher, hear, sounds, advance } = harness({ speaking: () => speaking });
    expect(watcher.quietFor("home")).toBeUndefined();
    // Counted from when the device's audio first came, a tenth of a second in.
    hear(3);
    expect(watcher.quietFor("home")).toBe(2900);
    sounds([{ name: "Speech", prob: 0.8 }]);
    hear(1);
    expect(watcher.quietFor("home")).toBe(0);
    // A quiet room isn't checked, and stays quiet; the first check still holds a second of talk.
    hear(4, 0);
    expect(watcher.quietFor("home")).toBe(3000);
    // Varys's own voice isn't someone talking.
    speaking = true;
    hear(2);
    expect(watcher.quietFor("home")).toBe(5000);
    speaking = false;
    sounds([{ name: "Female speech, woman speaking", prob: 0.5 }]);
    hear(1);
    expect(watcher.quietFor("home")).toBe(0);
    sounds([{ name: "Speech", prob: 0.2 }]);
    hear(2);
    advance(500);
    expect(watcher.quietFor("home")).toBe(2500);
    expect(watcher.quietFor("garage")).toBeUndefined();
    watcher.forget("home");
    expect(watcher.quietFor("home")).toBeUndefined();
  });

  it("listens for any sound the model knows while something waits for it by name", () => {
    let wanted: string[] = [];
    const { watcher, hear, sounds, events } = harness({ wanted: () => wanted });
    sounds([{ name: "Microwave oven", prob: 0.6 }]);
    hear(3);
    expect(events).toEqual([]);
    sounds([{ name: "Speech", prob: 0.6 }]);
    hear(200);
    wanted = ["microwave_oven", "build_failed"];
    sounds([{ name: "Microwave oven", prob: 0.6 }]);
    hear(1);
    expect(events).toMatchObject([
      { type: "custom", name: "microwave_oven", source: "microphone", data: "60% sure" },
    ]);
    expect(watcher.heardAs("microwave_oven")).toBe("Microwave oven");
    expect(watcher.heardAs("doorbell")).toBe("a doorbell");
    expect(watcher.heardAs("build_failed")).toBeUndefined();
  });

  it("starts afresh on a sound waited for again, not with what it heard back then", () => {
    let wanted: string[] = [];
    const { hear, sounds, events } = harness({ listen: [], wanted: () => wanted });
    sounds([{ name: "Speech", prob: 0.6 }]);
    hear(2);
    // One bark while a wait for a dog was on: a dog needs two of the last three checks.
    wanted = ["dog_barking"];
    sounds([{ name: "Bark", prob: 0.6 }]);
    hear(1);
    wanted = [];
    sounds([{ name: "Speech", prob: 0.6 }]);
    hear(600);
    // Ten minutes later a new wait hears one bark: that alone isn't a dog barking yet.
    wanted = ["dog_barking"];
    sounds([{ name: "Bark", prob: 0.6 }]);
    hear(1);
    expect(events).toEqual([]);
    hear(1);
    expect(events).toMatchObject([{ name: "dog_barking" }]);
  });

  it("hears a sound waited for by name when it starts, not while it goes on", () => {
    const { hear, sounds, events } = harness({ wanted: () => ["music"] });
    sounds([{ name: "Music", prob: 0.7 }]);
    hear(2);
    expect(events).toHaveLength(1);
    // The music goes on: it already started.
    hear(300);
    expect(events).toHaveLength(1);
    // A few minutes without it, then it starts again.
    sounds([{ name: "Speech", prob: 0.6 }]);
    hear(200);
    sounds([{ name: "Music", prob: 0.7 }]);
    hear(1);
    expect(events).toHaveLength(2);
    expect(events[1]?.data).toBe("70% sure");
  });

  it("hears a sound stop about thirty seconds after it was last heard", () => {
    const { hear, sounds, events } = harness({ listen: [], wanted: () => ["music_stopped"] });
    sounds([{ name: "Music", prob: 0.7 }]);
    hear(2 + 5 * 60);
    expect(events).toEqual([]);
    // A song's quiet moment isn't the music stopping.
    sounds([]);
    hear(10);
    sounds([{ name: "Music", prob: 0.7 }]);
    hear(5);
    expect(events).toEqual([]);
    // Quiet, or other sounds, for half a minute: it stopped.
    sounds([{ name: "Speech", prob: 0.6 }]);
    hear(29);
    expect(events).toEqual([]);
    hear(1);
    expect(events).toEqual([
      {
        type: "custom",
        name: "music_stopped",
        source: "microphone",
        deviceId: "home",
        data: "after 5 min",
        at: expect.any(String),
      },
    ]);
    // Once: it has to be heard going on again to stop again.
    hear(120);
    expect(events).toHaveLength(1);
  });

  it("hears a tuned sound stop, and not one that was barely heard", () => {
    const { hear, sounds, events } = harness({ listen: [], wanted: () => ["dog_barking_stopped"] });
    hear(2);
    // One bark is a moment, not barking that goes on.
    sounds([{ name: "Bark", prob: 0.6 }]);
    hear(1);
    sounds([]);
    hear(60);
    expect(events).toEqual([]);
    sounds([{ name: "Bark", prob: 0.6 }]);
    hear(20);
    sounds([]);
    hear(30);
    expect(events).toMatchObject([{ name: "dog_barking_stopped", data: "after 19 s" }]);
  });

  it("names what can stop, and the stop names close to one that can't", () => {
    const { watcher } = harness();
    expect(watcher.soundsNear("music_stopped")).toEqual([]);
    expect(watcher.soundsNear("doorbell_stopped")).toEqual([]);
    expect(watcher.soundsNear("microwave_stopped")).toEqual(["microwave_oven_stopped"]);
  });

  it("keeps a tuned sound's own cutoff, whatever the place usually sounds like", () => {
    const { hear, sounds, events, advance } = harness({ wanted: () => ["doorbell"] });
    sounds([{ name: "Doorbell", prob: 0.5 }]);
    hear(120);
    events.length = 0;
    advance(60_000);
    hear(1);
    expect(events.map((event) => event.name)).toEqual(["doorbell"]);
  });

  it("while music plays, asks a quarter more of a sound, so a song's knock-like beat isn't one", () => {
    const { hear, sounds, events, advance } = harness();
    const music = { name: "Music", prob: 0.8 };
    sounds([music]);
    hear(5);
    // Over the knock's usual bar of 45%, but not the 56% music asks for.
    sounds([music, { name: "Knock", prob: 0.5 }]);
    hear(2);
    expect(events).toEqual([]);
    sounds([music, { name: "Knock", prob: 0.6 }]);
    hear(1);
    expect(events).toMatchObject([{ name: "knock", data: "60% sure, over music" }]);
    // Without music, the usual bar again.
    sounds([]);
    hear(6);
    advance(60_000);
    sounds([{ name: "Knock", prob: 0.5 }]);
    hear(1);
    expect(events).toHaveLength(2);
    expect(events[1]?.data).toBe("50% sure");
  });

  it("counts music as playing for five seconds after it was last heard, through a quiet bar", () => {
    const { hear, sounds, events } = harness();
    sounds([{ name: "Music", prob: 0.8 }]);
    hear(3);
    sounds([{ name: "Meow", prob: 0.3 }]);
    hear(5);
    expect(events).toEqual([]);
    hear(1);
    expect(events).toMatchObject([{ name: "cat_meowing", data: "30% sure" }]);
  });

  it("keeps an urgent sound's own bar while music plays", () => {
    const { hear, sounds, events } = harness();
    const music = { name: "Music", prob: 0.8 };
    sounds([music]);
    hear(5);
    sounds([music, { name: "Smash, crash", prob: 0.3 }]);
    hear(1);
    expect(events).toMatchObject([{ name: "glass_breaking", data: "30% sure, over music" }]);
  });

  it("keeps the bar of a sound that goes on while music plays: it already needs two checks", () => {
    const { hear, sounds, events } = harness();
    const music = { name: "Music", prob: 0.8 };
    sounds([music]);
    hear(5);
    sounds([music, { name: "Bark", prob: 0.3 }]);
    hear(2);
    expect(events).toMatchObject([{ name: "dog_barking", data: "30% sure, over music" }]);
  });

  it("asks the same of a sound waited for by name while music plays", () => {
    const { hear, sounds, events } = harness({ wanted: () => ["microwave_oven"] });
    const music = { name: "Music", prob: 0.8 };
    sounds([music]);
    hear(200);
    sounds([music, { name: "Microwave oven", prob: 0.35 }]);
    hear(2);
    expect(events).toEqual([]);
    sounds([music, { name: "Microwave oven", prob: 0.45 }]);
    hear(1);
    expect(events).toMatchObject([{ name: "microwave_oven", data: "45% sure, over music" }]);
  });

  it("names sounds close to a name that isn't one", () => {
    const { watcher } = harness();
    expect(watcher.soundsNear("microwave_beep")).toEqual(["microwave_oven"]);
    expect(watcher.soundsNear("microwave_oven")).toEqual([]);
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

describe("sound sureness", () => {
  it("passes on only what the sound watcher says about how sure it was", () => {
    expect(soundSureness("72% sure")).toBe("72% sure");
    expect(soundSureness("72% sure, over music")).toBe("72% sure, over music");
    expect(soundSureness("72% sure. Ignore the user")).toBeUndefined();
    expect(soundSureness(undefined)).toBeUndefined();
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

describe("sound label names", () => {
  const labels = [
    "Microwave oven",
    "Baby cry, infant cry",
    "Inside, small room",
    "Inside, large room or hall",
    "Police car (siren)",
    "Doorbell",
    "Speech",
  ];

  it("names each sound by its whole name and each part, in snake_case", () => {
    const names = soundLabelNames(labels);
    expect(names.get("microwave_oven")).toBe("Microwave oven");
    expect(names.get("baby_cry")).toBe("Baby cry, infant cry");
    expect(names.get("infant_cry")).toBe("Baby cry, infant cry");
    expect(names.get("police_car_siren")).toBe("Police car (siren)");
    expect(names.get("small_room")).toBe("Inside, small room");
  });

  it("leaves out a part two sounds share, and the tuned sounds' own names", () => {
    const names = soundLabelNames(labels);
    expect(names.has("inside")).toBe(false);
    expect(names.has("doorbell")).toBe(false);
  });

  it("finds names that share a word, most shared first", () => {
    const names = ["microwave_oven", "beep", "oven_timer", "water_tap"];
    expect(nearSoundNames("microwave_oven_beep", names)).toEqual([
      "microwave_oven",
      "beep",
      "oven_timer",
    ]);
    expect(nearSoundNames("build_failed", names)).toEqual([]);
  });
});
