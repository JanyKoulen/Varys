import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bargesInNow, createDucking } from "../../src/conversation/talk-over.js";
import type { Hearing, WhoseVoice } from "../../src/voice/hearing.js";
import type { VoiceCheck } from "../../src/voice/your-voice.js";

/** What the microphone hears now, set by each test. */
function fakeHearing() {
  const heard = {
    closeSpeechMs: 0,
    lastCloseAt: undefined as number | undefined,
    voice: "unknown" as WhoseVoice,
  };
  const hearing: Hearing = {
    accept: () => {},
    closeSpeechMs: () => heard.closeSpeechMs,
    current: () => [],
    audioSince: () => [],
    lastCloseAt: () => heard.lastCloseAt,
    lastUserAt: () => undefined,
    userSince: () => ({ heard: true, why: "test" }),
    voiceNow: () => heard.voice,
    vouch: () => {},
    learn: () => {},
  };
  return { hearing, heard };
}

const knownVoice: VoiceCheck = {
  ready: () => true,
  score: () => 1,
  threshold: 0.5,
  learn: () => "",
};

describe("talking over Claude's answer", () => {
  it("stops it once the user has talked over it for a second", () => {
    const { hearing, heard } = fakeHearing();
    heard.closeSpeechMs = 1200;
    heard.lastCloseAt = 1000;
    expect(bargesInNow(hearing, undefined, 1100)).toBe(true);
    heard.closeSpeechMs = 400;
    expect(bargesInNow(hearing, undefined, 1100)).toBe(false);
  });

  it("doesn't stop it for talk that ended before, e.g. the request it answers", () => {
    const { hearing, heard } = fakeHearing();
    heard.closeSpeechMs = 2000;
    heard.lastCloseAt = 1000;
    expect(bargesInNow(hearing, undefined, 1600)).toBe(false);
  });

  it("only stops it for the user's own voice once Varys knows it", () => {
    const { hearing, heard } = fakeHearing();
    heard.closeSpeechMs = 1200;
    heard.lastCloseAt = 1000;
    heard.voice = "other";
    expect(bargesInNow(hearing, knownVoice, 1100)).toBe(false);
    heard.voice = "user";
    expect(bargesInNow(hearing, knownVoice, 1100)).toBe(true);
  });
});

describe("turning Varys down while the user talks over it", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    const changes: boolean[] = [];
    let speaking = true;
    const ducking = createDucking({
      duck: (_deviceId, ducked) => changes.push(ducked),
      isSpeaking: () => speaking,
      now: () => Date.now(),
    });
    const { hearing, heard } = fakeHearing();
    return {
      ducking,
      hearing,
      heard,
      changes,
      stopSpeaking: () => {
        speaking = false;
      },
    };
  }

  /** Varys has been speaking a moment, and the user is talking over it now. */
  function talkOver(state: ReturnType<typeof setup>) {
    state.ducking.heard("mac", state.hearing);
    vi.advanceTimersByTime(300);
    state.heard.closeSpeechMs = 300;
    state.heard.lastCloseAt = Date.now();
    state.ducking.heard("mac", state.hearing);
  }

  it("turns it down at once, and back up once the user has been quiet a while", () => {
    const state = setup();
    talkOver(state);
    expect(state.changes).toEqual([true]);
    vi.advanceTimersByTime(1400);
    expect(state.changes).toEqual([true]);
    vi.advanceTimersByTime(200);
    expect(state.changes).toEqual([true, false]);
  });

  it("keeps it down while the user goes on talking", () => {
    const state = setup();
    talkOver(state);
    vi.advanceTimersByTime(1000);
    state.heard.lastCloseAt = Date.now();
    state.ducking.heard("mac", state.hearing);
    vi.advanceTimersByTime(1000);
    expect(state.changes).toEqual([true]);
    vi.advanceTimersByTime(600);
    expect(state.changes).toEqual([true, false]);
  });

  it("doesn't turn down the first sound of a reply, or for a voice that isn't the user's", () => {
    const first = setup();
    first.heard.closeSpeechMs = 300;
    first.heard.lastCloseAt = Date.now();
    first.ducking.heard("mac", first.hearing);
    expect(first.changes).toEqual([]);

    const other = setup();
    other.heard.voice = "other";
    talkOver(other);
    expect(other.changes).toEqual([]);
  });

  it("brings it back up once Varys stops talking, or the device goes away", () => {
    const stopped = setup();
    talkOver(stopped);
    stopped.stopSpeaking();
    stopped.ducking.heard("mac", stopped.hearing);
    expect(stopped.changes).toEqual([true, false]);

    const gone = setup();
    talkOver(gone);
    gone.ducking.forget("mac");
    expect(gone.changes).toEqual([true, false]);
    vi.advanceTimersByTime(5000);
    expect(gone.changes).toEqual([true, false]);
  });
});
