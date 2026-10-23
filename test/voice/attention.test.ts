import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeMinDb,
  createEars,
  createHearing,
  type Ears,
  joinAudio,
  levelDb,
  type Utterance,
} from "../../src/voice/attention.js";
import type { SpeechDetector } from "../../src/voice/speech-detector.js";

/** 100 ms of 16 kHz audio at about this level. */
function piece(db: number): Int16Array {
  const amplitude = db <= -96 ? 0 : Math.round(10 ** (db / 20) * 0x8000);
  return new Int16Array(1600).fill(amplitude);
}

/** Speech is whatever is louder than -60 dB, so tests decide by level alone. */
const ears: Ears = (audio) => {
  const level = levelDb(audio);
  return { speech: level > -60, levelDb: level };
};

describe("hearing", () => {
  let clock = 0;
  const now = () => clock;
  let heard: Utterance[];
  let hearing: ReturnType<typeof createHearing>;

  beforeEach(() => {
    vi.useFakeTimers();
    clock = 0;
    heard = [];
    hearing = createHearing(ears, (utterance) => heard.push(utterance), now);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function play(db: number, ms: number) {
    for (let at = 0; at < ms; at += 100) {
      clock += 100;
      hearing.accept(piece(db));
    }
  }

  it("measures loudness in dB below full scale", () => {
    expect(levelDb(new Int16Array(10))).toBe(-96);
    expect(levelDb(piece(-20))).toBeCloseTo(-20, 0);
  });

  it("tells close speech from a TV across a quiet room", () => {
    play(-75, 2000);
    play(-20, 1200);
    play(-75, 1000);
    play(-42, 1500);
    play(-75, 1000);

    expect(heard.map((utterance) => utterance.close)).toEqual([true, false]);
    expect(heard[1]?.why).toBe("it was quiet or far away, like another room, a TV or music");
  });

  it("needs more than a moment of close sound, so a cough or a door isn't speech", () => {
    play(-75, 2000);
    play(-15, 200);
    play(-75, 1000);
    expect(heard.map((utterance) => utterance.close)).toEqual([false]);
  });

  it("judges loudness against the room, so a loud room needs a louder voice", () => {
    // The room hums at -50 dB, which counts as quiet here, and the user is only 10 dB above it.
    const noisy: Ears = (audio) => {
      const level = levelDb(audio);
      return { speech: level > -45, levelDb: level };
    };
    const inNoise = createHearing(noisy, (utterance) => heard.push(utterance), now);
    for (const [db, ms] of [
      [-50, 2000],
      [-40, 1000],
      [-50, 1000],
    ] as const) {
      for (let at = 0; at < ms; at += 100) {
        clock += 100;
        inNoise.accept(piece(db));
      }
    }
    expect(heard.map((utterance) => utterance.close)).toEqual([false]);
  });

  it("takes sound that never pauses for TV or music", () => {
    play(-75, 1000);
    play(-20, 25_000);
    expect(heard[0]?.close).toBe(false);
    expect(heard[0]?.why).toContain("without a pause, like TV or music");
  });

  it("says when a TV or music filled the room before someone spoke", () => {
    play(-75, 1000);
    for (let i = 0; i < 10; i++) {
      play(-45, 1800);
      play(-75, 200);
    }
    play(-75, 800);
    play(-20, 1000);
    play(-75, 1000);
    expect(heard.at(-1)).toEqual(expect.objectContaining({ close: true, busyRoom: true }));
  });

  it("keeps a moment from before the speech, so the first word isn't cut", () => {
    play(-75, 1000);
    play(-20, 500);
    play(-75, 1000);
    const audio = joinAudio(heard[0]?.audio ?? []);
    // 300 ms before, 500 ms of speech, and the pause that ended it.
    expect(audio.length).toBe(16 * (300 + 500 + 700));
  });

  it("follows how much close speech is going on now, for barge-in", () => {
    play(-75, 1000);
    play(-20, 400);
    expect(hearing.closeSpeechMs()).toBe(400);
    expect(hearing.current().length).toBe(7);
    expect(hearing.lastCloseAt()).toBe(clock);
  });

  it("ends an utterance when the microphone stops sending", () => {
    play(-75, 1000);
    play(-20, 600);
    expect(heard).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(heard.map((utterance) => utterance.close)).toEqual([true]);
  });
});

describe("ears", () => {
  it("count loud sound as speech without a speech detector", () => {
    const hear = createEars();
    expect(hear(piece(closeMinDb))).toEqual({ speech: true, levelDb: expect.any(Number) });
    expect(hear(piece(-70)).speech).toBe(false);
  });

  it("ask the speech detector whether someone is talking", () => {
    let speaking = false;
    const fed: number[] = [];
    const detector: SpeechDetector = {
      accept: (samples) => {
        fed.push(samples.length);
        return [];
      },
      get speaking() {
        return speaking;
      },
      flush: () => [],
    };
    const hear = createEars(detector);
    expect(hear(piece(-20)).speech).toBe(false);
    speaking = true;
    expect(hear(piece(-70)).speech).toBe(true);
    expect(fed).toEqual([1600, 1600]);
  });
});
