import { describe, expect, it } from "vitest";
import { createHearsBest, marginDb } from "../../src/server/hears-best.js";

/** 20 ms of a steady sound: 30 is a quiet room (-61 dB), 3000 someone talking close (-21 dB). */
const piece = (value: number) => new Int16Array(320).fill(value);

/** Both microphones hear `near` and `far` for `ms`, from `from` on. */
function hear(
  levels: ReturnType<typeof createHearsBest>,
  from: number,
  ms: number,
  near: number,
  far: number,
): number {
  let at = from;
  for (; at < from + ms; at += 20) {
    levels.heard("near", piece(near), at);
    levels.heard("far", piece(far), at);
  }
  return at;
}

describe("hears best", () => {
  it("names the microphone that hears a sound clearly better than the one in use", () => {
    const levels = createHearsBest();
    let at = hear(levels, 0, 3000, 30, 30);
    expect(levels.better("far", at)).toBeUndefined();
    at = hear(levels, at, 200, 3000, 300);
    const better = levels.better("far", at);
    expect(better?.best.deviceId).toBe("near");
    expect(better?.best.aboveQuietDb).toBeGreaterThan(
      (better?.current.aboveQuietDb ?? 0) + marginDb,
    );
  });

  it("says which pieces are a sound above the microphone's quiet", () => {
    const levels = createHearsBest();
    // Before it knows the room's quiet, nothing is.
    expect(levels.heard("near", piece(3000), 0)).toBe(false);
    const at = hear(levels, 20, 3000, 30, 30);
    expect(levels.heard("near", piece(30), at)).toBe(false);
    expect(levels.heard("near", piece(3000), at + 20)).toBe(true);
  });

  it("keeps the one in use when another hears about the same", () => {
    const levels = createHearsBest();
    let at = hear(levels, 0, 3000, 30, 30);
    at = hear(levels, at, 200, 3000, 2000);
    expect(levels.better("far", at)).toBeUndefined();
  });

  it("judges each microphone against its own quiet, not by loudness alone", () => {
    const levels = createHearsBest();
    // The far microphone is turned up: its room is louder, and so is the sound, but less above it.
    let at = hear(levels, 0, 3000, 30, 600);
    at = hear(levels, at, 200, 1500, 2000);
    expect(levels.better("far", at)?.best.deviceId).toBe("near");
  });

  it("lets a lasting sound become the room's quiet", () => {
    const levels = createHearsBest();
    let at = hear(levels, 0, 3000, 30, 30);
    // The TV next to one microphone, for a minute.
    at = hear(levels, at, 60_000, 3000, 30);
    expect(levels.better("far", at)).toBeUndefined();
  });

  it("forgets a microphone that went away", () => {
    const levels = createHearsBest();
    let at = hear(levels, 0, 3000, 30, 30);
    at = hear(levels, at, 200, 3000, 30);
    levels.forget("near");
    expect(levels.better("far", at)).toBeUndefined();
  });
});

describe("hears best, with a noise canceller", () => {
  it("doesn't let a microphone that hears silence between words win everything", () => {
    const levels = createHearsBest();
    // The phone's noise canceller makes its quiet digital silence; the computer hears the room.
    let at = hear(levels, 0, 3000, 30, 0);
    // The user talks at the computer; the phone, across the room, turns them up as loud.
    at = hear(levels, at, 200, 3000, 3000);
    expect(levels.better("near", at)).toBeUndefined();
  });

  it("waits to know a microphone's quiet before it judges it", () => {
    const levels = createHearsBest();
    const at = hear(levels, 0, 500, 3000, 30);
    expect(levels.better("far", at)).toBeUndefined();
  });
});
