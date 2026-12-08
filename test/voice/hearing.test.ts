import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { joinPcm16, levelDb } from "../../src/voice/audio.js";
import {
  closeMinDb,
  createEars,
  createHearing,
  type Ears,
  type Utterance,
} from "../../src/voice/hearing.js";
import type { SpeechDetector } from "../../src/voice/speech-detector.js";
import type { VoiceCheck } from "../../src/voice/your-voice.js";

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
    const audio = joinPcm16(heard[0]?.audio ?? []);
    // 300 ms before, 500 ms of speech, and the pause that ended it.
    expect(audio.length).toBe(16 * (300 + 500 + 700));
  });

  it("gives the audio of the user's turn across its pauses, from a moment before it began", () => {
    play(-75, 1000);
    play(-20, 500);
    play(-75, 900);
    play(-20, 400);
    play(-75, 300);
    // 300 ms before the first speech, and everything since.
    expect(joinPcm16(hearing.audioSince(0)).length).toBe(16 * (300 + 500 + 900 + 400 + 300));
    // From a moment on: only what came after it.
    expect(joinPcm16(hearing.audioSince(2400)).length).toBe(16 * (400 + 300));
  });

  it("keeps the last 8 seconds of audio and no more", () => {
    play(-20, 500);
    play(-75, 9000);
    expect(hearing.audioSince(0)).toEqual([]);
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

describe("hearing, once it knows the user's voice", () => {
  let clock = 0;
  const now = () => clock;
  let heard: Utterance[];
  let learned: string[];
  let ready: boolean;
  let hearing: ReturnType<typeof createHearing>;

  /** 100 ms of the user's voice, or someone else's, at about this level. */
  function voiced(db: number, who: "user" | "tv"): Int16Array {
    const amplitude = Math.round(10 ** (db / 20) * 0x8000);
    return new Int16Array(1600).fill((amplitude & ~1) | (who === "tv" ? 1 : 0));
  }
  const whose = (speech: Int16Array[]) =>
    speech.filter((piece) => (piece[0] ?? 0) % 2 === 0).length * 2 > speech.length ? "user" : "tv";
  const voice: VoiceCheck = {
    threshold: 0.4,
    ready: () => ready,
    score: (speech) => (whose(speech) === "user" ? 0.8 : 0.05),
    learn: (speech) => {
      learned.push(whose(speech));
      return "learned";
    },
  };

  beforeEach(() => {
    vi.useFakeTimers();
    clock = 0;
    heard = [];
    learned = [];
    ready = true;
    hearing = createHearing(ears, (utterance) => heard.push(utterance), now, { voice });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function play(db: number, ms: number, who: "user" | "tv" = "user") {
    for (let at = 0; at < ms; at += 100) {
      clock += 100;
      hearing.accept(db <= -70 ? piece(db) : voiced(db, who));
    }
  }

  it("takes a TV as loud as the user for someone else", () => {
    play(-75, 2000);
    play(-20, 1500, "tv");
    play(-75, 1000);
    play(-20, 1500);
    play(-75, 1000);

    expect(heard.map((utterance) => [utterance.voice, utterance.mine])).toEqual([
      ["other", false],
      ["user", true],
    ]);
    expect(heard[0]?.why).toBe("it wasn't your voice (0.05 alike)");
  });

  it("knows the user across the room, where loudness alone wouldn't", () => {
    play(-75, 2000);
    play(-42, 1500);
    play(-75, 1000);
    expect(heard[0]).toEqual(expect.objectContaining({ voice: "user", close: false, mine: true }));
  });

  it("says whether words heard since then were the user's", () => {
    play(-75, 2000);
    const before = clock;
    play(-20, 1500, "tv");
    expect(hearing.userSince(before)).toEqual({
      heard: false,
      why: expect.stringContaining("wasn't your voice"),
      other: true,
    });
    play(-20, 1500);
    expect(hearing.userSince(before)).toEqual({ heard: true, why: "it was in your voice" });
  });

  it("goes by loudness for a word too short to tell, unless someone else spoke meanwhile", () => {
    play(-75, 2000);
    const before = clock;
    play(-20, 400);
    play(-75, 1000);
    expect(heard[0]?.voice).toBe("unknown");
    expect(hearing.userSince(before).heard).toBe(true);
    play(-20, 1500, "tv");
    expect(hearing.userSince(before).heard).toBe(false);
  });

  it("checks the voice as speech goes on, for barge-in", () => {
    play(-75, 2000);
    play(-20, 500);
    expect(hearing.voiceNow()).toBe("unknown");
    play(-20, 600, "tv");
    expect(hearing.voiceNow()).toBe("other");
  });

  it("learns from what 'Hey Varys' vouches for, unless a TV or music was on", () => {
    ready = false;
    play(-75, 2000);
    play(-20, 800);
    hearing.vouch();
    play(-75, 1000);
    // Learning waits until what was said has gone on its way.
    expect(heard).toHaveLength(1);
    expect(learned).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(learned).toEqual(["user"]);

    // Vouched just after it ended, it still counts.
    play(-20, 800);
    play(-75, 1000);
    hearing.vouch();
    vi.advanceTimersByTime(1);
    expect(learned).toEqual(["user", "user"]);

    for (let i = 0; i < 10; i++) {
      play(-45, 1800, "tv");
      play(-75, 200);
    }
    play(-75, 800);
    play(-20, 1000);
    hearing.vouch();
    play(-75, 1000);
    vi.advanceTimersByTime(1);
    expect(learned).toEqual(["user", "user"]);
  });

  it("keeps what the user says over music that never pauses, from shortly before their voice", () => {
    play(-75, 2000);
    // Music fills the room, with no pause to end an utterance.
    play(-20, 15_000, "tv");
    const userFrom = clock;
    play(-20, 3000);
    play(-20, 5000, "tv");
    play(-75, 1000);

    expect(heard).toHaveLength(1);
    expect(heard[0]).toEqual(expect.objectContaining({ voice: "user", mine: true }));
    // Kept from about two seconds before the user's voice, not the 15 s of music before it.
    const keptMs = (heard[0]?.audio.length ?? 0) * 100;
    expect(keptMs).toBeGreaterThan(clock - 1000 - userFrom);
    expect(keptMs).toBeLessThan(clock - 1000 - userFrom + 3500);
    expect(heard[0]?.startedAt).toBeGreaterThan(userFrom - 3500);
  });

  it("still takes music that never pauses, without the user's voice, for music", () => {
    play(-75, 2000);
    play(-20, 25_000, "tv");
    play(-75, 1000);
    expect(heard[0]).toEqual(expect.objectContaining({ voice: "other", mine: false }));
  });

  it("goes by loudness alone until it knows the voice", () => {
    ready = false;
    play(-75, 2000);
    play(-20, 1500, "tv");
    play(-75, 1000);
    expect(heard[0]).toEqual(expect.objectContaining({ voice: "unknown", mine: true }));
  });
});
