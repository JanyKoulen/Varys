import { describe, expect, it } from "vitest";
import { evaluateRoom, evaluateSound, loop, summarize } from "../../src/voice/sound-eval.js";
import type { SoundTagger } from "../../src/voice/sounds.js";

const second = 16_000;

/** Audio at a steady level that the fake tagger reads back as a sound. */
function tone(level: number, seconds: number) {
  return new Int16Array(seconds * second).fill(level);
}

/**
 * Hears a knock when the loudest sample is about 8000 or more, which only the knock clip
 * reaches; the room's noise, at 2000, sounds like a doorbell to it.
 */
const tagger: SoundTagger = {
  tag(samples) {
    let peak = 0;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    const level = peak * 0x7fff;
    if (level >= 7000) return [{ name: "Knock", prob: 0.9 }];
    if (level >= 900) return [{ name: "Doorbell", prob: 0.5 }];
    return [];
  },
};

describe("sound eval", () => {
  it("plays clips again from the first until it lasts long enough", () => {
    const looped = loop([{ name: "a", samples: new Int16Array([1, 2, 3]) }], 0.0005);
    expect([...looped]).toEqual([1, 2, 3, 1, 2, 3, 1, 2]);
  });

  it("starts partway into the clips when asked", () => {
    const clips = [
      { name: "a", samples: new Int16Array([1, 2]) },
      { name: "b", samples: new Int16Array([3, 4, 5]) },
    ];
    // 3 samples in: the second clip's second sample.
    expect([...loop(clips, 0.0004, 3 / 16_000)]).toEqual([4, 5, 1, 2, 3, 4]);
  });

  it("counts every event in a room's noise as a false alarm", () => {
    const room = evaluateRoom("tv", [{ name: "tv.wav", samples: tone(2000, 5) }], tagger, {}, 180);
    expect(room.seconds).toBeCloseTo(180);
    // One doorbell a minute: the watcher stays quiet about the same sound for 60 s.
    expect(room.alarms.map((alarm) => alarm.event)).toEqual(["doorbell", "doorbell", "doorbell"]);
  });

  it("hears a sound in a quiet room and under a room's noise", () => {
    const knock = { name: "knock.wav", samples: tone(10_000, 1) };
    const quiet = evaluateSound("knock", knock, tagger);
    expect(quiet).toMatchObject({ event: "knock", room: undefined, heard: true, others: [] });
    const tv = { name: "tv", clips: [{ name: "tv.wav", samples: tone(2000, 5) }] };
    const noisy = evaluateSound("knock", knock, tagger, {}, tv);
    expect(noisy).toMatchObject({ room: "tv", heard: true });
    expect(noisy.others.map((other) => other.event)).toContain("doorbell");
  });

  it("misses a sound too quiet to stand out", () => {
    const quiet = evaluateSound("knock", { name: "soft.wav", samples: tone(500, 1) }, tagger);
    expect(quiet.heard).toBe(false);
  });

  it("sums up false alarms per hour and how often each sound was heard", () => {
    const text = summarize(
      [{ room: "tv", seconds: 1800, alarms: [{ event: "doorbell", at: 3 }] }],
      [
        { event: "knock", clip: "a", room: undefined, heard: true, others: [] },
        { event: "knock", clip: "a", room: "tv", heard: false, others: [] },
      ],
    );
    expect(text).toContain("1 in 0.5 h of 1 rooms (2.0 per hour)");
    expect(text).toContain("tv: doorbell x1");
    expect(text).toMatch(/knock\s+1\/1 100%\s+0\/1 0%\s+0/);
  });
});
