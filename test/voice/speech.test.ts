import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioChunk, AudioStream } from "../../src/core/providers.js";
import { createSpeech, remainder } from "../../src/voice/speech.js";
import { createSpeechPace, type SpeechPace } from "../../src/voice/speech-pace.js";

afterEach(() => {
  vi.useRealTimers();
});

/** Speech whose sentences become numbered chunks, played as fast as they arrive. */
function speechFor(options: { failOn?: string; maxChars?: number; idleMs?: number } = {}) {
  const synthesized: string[] = [];
  const played: string[] = [];
  const aborted: string[] = [];
  let plays = 0;
  const speech = createSpeech({
    synthesize: async (text, signal) => {
      synthesized.push(text);
      signal.addEventListener("abort", () => aborted.push(text));
      if (text === options.failOn) throw new Error("voice down");
      const index = synthesized.length;
      return (async function* (): AudioStream {
        yield { sampleRate: 24_000, channels: 1, samples: Int16Array.of(index) };
      })();
    },
    play: async (audio: AsyncIterable<AudioChunk>) => {
      plays += 1;
      for await (const chunk of audio) played.push(synthesized[(chunk.samples[0] ?? 0) - 1] ?? "");
    },
    ...(options.maxChars === undefined ? {} : { maxChars: options.maxChars }),
    ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
  });
  return { speech, synthesized, played, aborted, plays: () => plays };
}

describe("createSpeech", () => {
  it("synthesizes each sentence once it is written and plays them in order as one stream", async () => {
    const { speech, synthesized, played, plays } = speechFor();
    speech.write("The build is ");
    expect(synthesized).toEqual([]);
    speech.write("green. Sam merged");
    expect(synthesized).toEqual(["The build is green."]);
    speech.write(" the fix. Two reviews wait.");
    speech.end("The build is green. Sam merged the fix. Two reviews wait.");
    await speech.done;
    expect(played).toEqual(["The build is green.", "Sam merged the fix.", "Two reviews wait."]);
    expect(plays()).toBe(1);
    expect(speech.said()).toBe("The build is green. Sam merged the fix. Two reviews wait.");
  });

  it("says the whole answer when nothing was written while it ran", async () => {
    const { speech, played } = speechFor();
    speech.end("Done. All good.");
    await speech.done;
    expect(played).toEqual(["Done.", "All good."]);
  });

  it("adds only what the whole answer has beyond what was written", async () => {
    const { speech, played } = speechFor();
    speech.write("First part.");
    speech.end("First part. Second part.");
    await speech.done;
    expect(played).toEqual(["First part.", "Second part."]);
  });

  it("says nothing for an empty answer and resolves at once", async () => {
    const { speech, plays } = speechFor();
    speech.end("");
    await speech.done;
    expect(plays()).toBe(0);
    expect(speech.said()).toBe("");
  });

  it("stops at once: nothing more is synthesized or played", async () => {
    const { speech, synthesized, played, aborted } = speechFor();
    speech.write("One. Two. ");
    speech.stop();
    await speech.done;
    speech.write("Three. ");
    speech.end("One. Two. Three. Four.");
    expect(synthesized).toEqual(["One.", "Two."]);
    expect(aborted).toEqual(["One.", "Two."]);
    expect(played).toEqual([]);
    expect(speech.stopped).toBe(true);
  });

  it("synthesizes the first sentence at once and two at a time, so a voice's limit isn't hit", async () => {
    let active = 0;
    let most = 0;
    const started: string[] = [];
    const played: string[] = [];
    const speech = createSpeech({
      synthesize: async (text) => {
        started.push(text);
        active += 1;
        most = Math.max(most, active);
        return (async function* (): AudioStream {
          await new Promise((resolve) => setTimeout(resolve, 5));
          active -= 1;
          yield { sampleRate: 24_000, channels: 1, samples: Int16Array.of(started.indexOf(text)) };
        })();
      },
      play: async (audio: AsyncIterable<AudioChunk>) => {
        for await (const chunk of audio) played.push(started[chunk.samples[0] ?? 0] ?? "");
      },
    });
    speech.end("One. Two. Three. Four. Five.");
    expect(started).toEqual(["One.", "Two."]);
    await speech.done;
    expect(most).toBe(2);
    expect(played).toEqual(["One.", "Two.", "Three.", "Four.", "Five."]);
  });

  it("skips a sentence the voice fails on and goes on", async () => {
    const { speech, played } = speechFor({ failOn: "Two." });
    speech.end("One. Two. Three.");
    await speech.done;
    expect(played).toEqual(["One.", "Three."]);
  });

  it("says a finished sentence when the writer pauses", async () => {
    vi.useFakeTimers();
    const { speech, synthesized } = speechFor();
    speech.write("Let me check that.");
    expect(synthesized).toEqual([]);
    await vi.advanceTimersByTimeAsync(600);
    expect(synthesized).toEqual(["Let me check that."]);
    speech.end();
  });

  it("says a sentence that clearly ended after a short pause, and waits longer otherwise", async () => {
    vi.useFakeTimers();
    const { speech, synthesized } = speechFor();
    speech.write("On it.");
    await vi.advanceTimersByTimeAsync(150);
    expect(synthesized).toEqual(["On it."]);
    // "3." may go on as "3.5", so it waits the full pause.
    speech.write(" The version is 3.");
    await vi.advanceTimersByTimeAsync(150);
    expect(synthesized).toEqual(["On it."]);
    speech.write("5 now!");
    await vi.advanceTimersByTimeAsync(150);
    expect(synthesized).toEqual(["On it.", "The version is 3.5 now!"]);
    speech.end();
  });

  it("says words without a full stop once the writer has gone quiet, if asked to", async () => {
    vi.useFakeTimers();
    const live = speechFor({ idleMs: 700 });
    live.speech.write("On it");
    await vi.advanceTimersByTimeAsync(600);
    expect(live.synthesized).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(live.synthesized).toEqual(["On it"]);
    // It goes on with whatever comes next.
    live.speech.write(" Checking the weather.");
    await vi.advanceTimersByTimeAsync(150);
    expect(live.synthesized).toEqual(["On it", "Checking the weather."]);
    live.speech.end();

    // An agent may pause mid-sentence between steps: its words wait for the rest.
    const agent = speechFor();
    agent.speech.write("You have three");
    await vi.advanceTimersByTimeAsync(5000);
    expect(agent.synthesized).toEqual([]);
    agent.speech.end();
    expect(agent.synthesized).toEqual(["You have three"]);
  });

  it("says an opening 'Sure,' at once while the rest is written, but not in a line said whole", async () => {
    vi.useFakeTimers();
    const streamed = speechFor();
    streamed.speech.write("Sure, ");
    streamed.speech.write("I'll check");
    expect(streamed.synthesized).toEqual(["Sure,"]);
    streamed.speech.write(" the weather.");
    streamed.speech.end();
    expect(streamed.synthesized).toEqual(["Sure,", "I'll check the weather."]);

    const whole = speechFor();
    whole.speech.end("Okay, talk soon.");
    expect(whole.synthesized).toEqual(["Okay, talk soon."]);
  });

  it("stops after about a minute of speech", async () => {
    const { speech, played } = speechFor({ maxChars: 20 });
    speech.end("A short one. Then a much longer sentence. And more.");
    await speech.done;
    expect(played).toEqual(["A short one.", "Then a…"]);
  });
});

describe("speech marks", () => {
  it("note when the first words, sentence and audio came", async () => {
    let clock = 0;
    const speech = createSpeech({
      now: () => clock,
      synthesize: async () => {
        clock = 300;
        return (async function* (): AudioStream {
          yield { sampleRate: 24_000, channels: 1, samples: Int16Array.of(1) };
        })();
      },
      play: async (audio) => {
        for await (const _ of audio);
      },
    });
    clock = 100;
    speech.write("Hello ");
    clock = 200;
    speech.end("Hello there.");
    await speech.done;
    expect(speech.marks()).toEqual({ text: 100, sentence: 200, audio: 300 });
  });
});

describe("remainder", () => {
  it("is what the whole text adds, ignoring spacing", () => {
    expect(remainder("", "All of it.")).toBe("All of it.");
    expect(remainder("Hello\nthere.", "Hello there. More.")).toBe(" More.");
    expect(remainder("Something else.", "Hello there.")).toBe("");
  });
});

describe("createSpeech with a slow voice", () => {
  /**
   * A voice that makes each sentence whole, one at a time, at 0.6 s a second of audio (65 ms
   * a character), and a speaker that plays in real time. Returns the breaks heard mid-reply.
   */
  async function sayWith(text: string, pace: SpeechPace | undefined) {
    let engine = Promise.resolve();
    const breaks: number[] = [];
    let firstSoundAt: number | undefined;
    const speech = createSpeech({
      now: () => Date.now(),
      ...(pace === undefined ? {} : { pace }),
      synthesize: async (sentence) => {
        const seconds = sentence.length * 0.065;
        const made = engine.then(
          () => new Promise<void>((done) => setTimeout(done, 600 * seconds)),
        );
        engine = made;
        return (async function* (): AudioStream {
          await made;
          yield {
            sampleRate: 1000,
            channels: 1,
            samples: new Int16Array(Math.round(seconds * 1000)),
          };
        })();
      },
      play: async (audio: AsyncIterable<AudioChunk>) => {
        let endsAt: number | undefined;
        for await (const chunk of audio) {
          const at = Date.now();
          firstSoundAt ??= at;
          if (endsAt !== undefined && at - endsAt > 250) breaks.push(at - endsAt);
          const ms = (chunk.samples.length / chunk.sampleRate) * 1000;
          await new Promise((done) => setTimeout(done, ms));
          endsAt = Date.now();
        }
      },
    });
    const started = Date.now();
    speech.end(text);
    const done = speech.done;
    await vi.runAllTimersAsync();
    await done;
    return { breaks, firstSoundMs: (firstSoundAt ?? started) - started };
  }

  const reply =
    "Sorry. You got cut off. Talk to you through what, the TV or the computer's speakers?";

  it("breaks mid-reply when it starts as soon as the first sentence is made", async () => {
    vi.useFakeTimers();
    const { breaks } = await sayWith(reply, undefined);
    expect(breaks.length).toBeGreaterThan(0);
  });

  it("starts a moment later instead, once it has heard how slow the voice is", async () => {
    vi.useFakeTimers();
    const pace = createSpeechPace();
    await sayWith("Welcome back. This is the first thing said today.", pace);
    const { breaks, firstSoundMs } = await sayWith(reply, pace);
    expect(breaks).toEqual([]);
    expect(firstSoundMs).toBeLessThan(2000);
  });
});
