import { describe, expect, it } from "vitest";
import { parseTape, type TapeEntry, tapeLine } from "../../src/recording/tape.js";
import { soundsOf } from "./replay.js";
import { readLive } from "./replay-live.js";

function tape(...entries: TapeEntry[]) {
  return parseTape(
    [{ t: 0, kind: "tape", v: 1, at: "2026-11-11T13:00:00.000Z" } as const, ...entries]
      .map(tapeLine)
      .join("\n"),
  );
}

const heard = (t: number, delta: string): TapeEntry => ({
  t,
  kind: "live",
  session: 1,
  dir: "got",
  event: { type: "session.input_transcript.delta", delta },
});

describe("soundsOf, from a tape as Varys records it", () => {
  it("gives each stretch of speech the words the live voice heard in it", () => {
    const sounds = soundsOf(
      tape(
        { t: 1000, kind: "speech", device: "mac", ms: 2000, db: -20 },
        heard(1800, "check the"),
        heard(3200, " build please"),
      ),
    );

    expect(sounds).toEqual([
      { at: 1000, ms: 2000, device: "mac", who: "user", db: -20, text: "check the build please" },
    ]);
  });

  it("spreads one turn the live voice heard over the stretches it spans, by their length", () => {
    const sounds = soundsOf(
      tape(
        { t: 0, kind: "speech", device: "mac", ms: 3000, db: -20 },
        { t: 3500, kind: "speech", device: "mac", ms: 1000, db: -20 },
        heard(4600, "one two three four five six seven eight"),
      ),
    );

    expect(sounds.map((sound) => sound.text)).toEqual([
      "one two three four five six",
      "seven eight",
    ]);
  });

  it("tells the user from someone else by the voice check, else by how loud it was", () => {
    const sounds = soundsOf(
      tape(
        { t: 0, kind: "speech", device: "mac", ms: 1000, db: -20 },
        { t: 1100, kind: "voice", score: 0.1 },
        { t: 3000, kind: "speech", device: "mac", ms: 1000, db: -42 },
        { t: 6000, kind: "speech", device: "mac", ms: 1000, db: -22 },
      ),
    );

    expect(sounds.map((sound) => sound.who)).toEqual(["other", "other", "user"]);
  });

  it("splits 'Hey Varys' off where the wake word fired, and keeps the rest", () => {
    const sounds = soundsOf(
      tape(
        { t: 0, kind: "speech", device: "mac", ms: 2400, db: -18 },
        { t: 700, kind: "wake", device: "mac" },
        { t: 2900, kind: "transcribed", ms: 2400, text: "Hey Varys, what's the time?" },
      ),
    );

    expect(sounds.map(({ at, ms, text }) => ({ at, ms, text }))).toEqual([
      { at: 0, ms: 700, text: "Hey Varys" },
      { at: 700, ms: 1700, text: "what's the time?" },
    ]);
  });

  it("makes up a stretch for words no stretch held, ending as they came in", () => {
    const sounds = soundsOf(tape(heard(5000, "play some jazz")));

    expect(sounds).toEqual([
      { at: 4100, ms: 900, device: "phone", who: "user", db: -20, text: "play some jazz" },
    ]);
  });
});

describe("readLive", () => {
  it("plays what the live voice said on its own, and answers Varys's asks anew", () => {
    const { cues, habits } = readLive(
      tape(
        { t: 100, kind: "live", session: 1, dir: "sent", event: { type: "session.start" } },
        { t: 900, kind: "live", session: 1, dir: "got", event: { type: "session.started" } },
        heard(2000, "check the build"),
        {
          t: 2600,
          kind: "live",
          session: 1,
          dir: "got",
          event: { type: "session.output_transcript.delta", delta: "Checking." },
        },
        {
          t: 4000,
          kind: "live",
          session: 1,
          dir: "sent",
          event: {
            type: "session.commentary.append",
            delegation_id: "d1",
            content: "Say exactly this to Alex, and nothing else: The build is green.",
          },
        },
        {
          t: 4700,
          kind: "live",
          session: 1,
          dir: "got",
          event: { type: "session.output_transcript.delta", delta: "The build is green." },
        },
      ),
    );

    expect(cues.map((cue) => cue.say?.text ?? cue.event?.type)).toEqual([
      "session.input_transcript.delta",
      "Checking.",
    ]);
    expect(habits.startMs).toEqual([800]);
    expect(habits.reactMs).toBe(700);
  });
});
