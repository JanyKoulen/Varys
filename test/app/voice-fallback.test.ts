import { describe, expect, it } from "vitest";
import { withSpeechFallback, withTranscriptionFallback } from "../../src/app/voice-fallback.js";
import {
  audioStreamOf,
  fakeSpeechToText,
  fakeTextToSpeech,
  silence,
} from "../../src/core/fakes.js";
import type { AudioChunk, AudioStream, TextToSpeech } from "../../src/core/providers.js";
import { createAsyncQueue } from "../../src/voice/async-queue.js";
import { SpeechStalled } from "../../src/voice/audio.js";

async function collect(stream: AudioStream): Promise<AudioChunk[]> {
  const chunks: AudioChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function failing(message: string): TextToSpeech {
  return {
    async synthesize() {
      throw new Error(message);
    },
  };
}

describe("speech fallback", () => {
  it("speaks with the fallback when the primary fails, logging once until it recovers", async () => {
    let now = 0;
    const lines: string[] = [];
    let fail = true;
    const primaryCalls: string[] = [];
    const primary: TextToSpeech = {
      async synthesize(text) {
        primaryCalls.push(text);
        if (fail) throw new Error("OpenAI request failed: Incorrect API key");
        return audioStreamOf([silence(10)]);
      },
    };
    const fallback = fakeTextToSpeech();
    const speech = withSpeechFallback(primary, fallback, {
      primaryLabel: "OpenAI voice",
      fallbackLabel: "local Kokoro voice",
      log: (line) => lines.push(line),
      retryAfterMs: 1000,
      now: () => now,
    });

    await collect(await speech.synthesize("Claude Code needs you to log in again."));
    await collect(await speech.synthesize("Second sentence."));
    expect(fallback.spoken.map((call) => call.text)).toEqual([
      "Claude Code needs you to log in again.",
      "Second sentence.",
    ]);
    expect(primaryCalls).toEqual(["Claude Code needs you to log in again."]);
    expect(lines).toEqual([
      "OpenAI voice failed (OpenAI request failed: Incorrect API key); using the local Kokoro voice for now",
    ]);

    now = 1000;
    fail = false;
    expect(await collect(await speech.synthesize("Back online."))).toHaveLength(1);
    expect(primaryCalls).toHaveLength(2);
    expect(fallback.spoken).toHaveLength(2);
  });

  it("switches when the stream fails before any audio", async () => {
    const primary: TextToSpeech = {
      async synthesize() {
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => Promise.reject(new Error("socket hang up")),
          }),
        };
      },
    };
    const fallback = fakeTextToSpeech();
    const speech = withSpeechFallback(primary, fallback, {
      primaryLabel: "OpenAI voice",
      fallbackLabel: "local Kokoro voice",
      log: () => {},
    });
    expect(await collect(await speech.synthesize("Hello."))).toHaveLength(1);
    expect(fallback.spoken).toEqual([{ text: "Hello." }]);
  });

  it("says the whole sentence in the fallback when the primary fails partway through", async () => {
    const primary: TextToSpeech = {
      async synthesize() {
        return (async function* () {
          yield silence(10);
          throw new Error("socket hang up");
        })();
      },
    };
    const fallback = fakeTextToSpeech();
    const lines: string[] = [];
    const speech = withSpeechFallback(primary, fallback, {
      primaryLabel: "OpenAI voice",
      fallbackLabel: "local Kokoro voice",
      log: (line) => lines.push(line),
    });
    // Nothing of the half-made sentence plays: only the fallback's whole sentence.
    expect(await collect(await speech.synthesize("You have two unread emails."))).toHaveLength(1);
    expect(fallback.spoken).toEqual([{ text: "You have two unread emails." }]);
    expect(lines[0]).toContain("using the local Kokoro voice for now");
  });

  it("changes voice for one sentence only when the primary stalls", async () => {
    let stall = true;
    const primary: TextToSpeech = {
      async synthesize() {
        const stalls = stall;
        return (async function* () {
          yield silence(10);
          if (stalls) throw new SpeechStalled("OpenAI speech stopped early");
        })();
      },
    };
    const fallback = fakeTextToSpeech();
    const lines: string[] = [];
    const speech = withSpeechFallback(primary, fallback, {
      primaryLabel: "OpenAI voice",
      fallbackLabel: "local Kokoro voice",
      log: (line) => lines.push(line),
    });
    await collect(await speech.synthesize("First."));
    stall = false;
    await collect(await speech.synthesize("Second."));
    expect(fallback.spoken).toEqual([{ text: "First." }]);
    expect(lines).toEqual([
      "OpenAI voice stalled partway through a sentence; said it in the local Kokoro voice",
    ]);
  });

  it("starts making a sentence before the one before it has played", async () => {
    const started: string[] = [];
    const primary: TextToSpeech = {
      async synthesize(text) {
        return (async function* () {
          started.push(text);
          yield silence(10);
        })();
      },
    };
    const speech = withSpeechFallback(primary, fakeTextToSpeech(), {
      primaryLabel: "a",
      fallbackLabel: "b",
      log: () => {},
    });
    const first = await speech.synthesize("One.");
    await speech.synthesize("Two.");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual(["One.", "Two."]);
    await collect(first);
  });

  it("starts a long sentence early once its audio arrives well ahead of real time", async () => {
    let now = 0;
    const download = createAsyncQueue<AudioChunk>();
    const primary: TextToSpeech = {
      async synthesize() {
        return download;
      },
    };
    const speech = withSpeechFallback(primary, fakeTextToSpeech(), {
      primaryLabel: "a",
      fallbackLabel: "b",
      log: () => {},
      now: () => now,
    });
    // About 4 s of speech; half a second of audio arrives every 100 ms, five times real time.
    const stream = await speech.synthesize("Forty characters of text are said here..");
    const played: AudioChunk[] = [];
    const playing = (async () => {
      for await (const chunk of stream) played.push(chunk);
    })();
    const arrive = async () => {
      download.push(silence(12_000));
      await new Promise((resolve) => setTimeout(resolve, 0));
      now += 100;
    };
    await arrive();
    await arrive();
    expect(played).toHaveLength(0);
    await arrive();
    // 1.5 s in hand, and the other 2.5 s will be in within 0.5 s: it starts.
    expect(played).toHaveLength(3);
    for (let i = 0; i < 5; i++) await arrive();
    download.end();
    await playing;
    expect(played).toHaveLength(8);
  });

  it("waits for the whole sentence when its audio comes barely faster than real time", async () => {
    let now = 0;
    const download = createAsyncQueue<AudioChunk>();
    const primary: TextToSpeech = {
      async synthesize() {
        return download;
      },
    };
    const speech = withSpeechFallback(primary, fakeTextToSpeech(), {
      primaryLabel: "a",
      fallbackLabel: "b",
      log: () => {},
      now: () => now,
    });
    const stream = await speech.synthesize("Forty characters of text are said here..");
    const played: AudioChunk[] = [];
    const playing = (async () => {
      for await (const chunk of stream) played.push(chunk);
    })();
    // Half a second of audio every 450 ms: too close to real time to risk running dry.
    for (let i = 0; i < 4; i++) {
      download.push(silence(12_000));
      await new Promise((resolve) => setTimeout(resolve, 0));
      now += 450;
    }
    expect(played).toHaveLength(0);
    for (let i = 0; i < 4; i++) download.push(silence(12_000));
    download.end();
    await playing;
    expect(played).toHaveLength(8);
  });

  it("surfaces the fallback's own failure", async () => {
    const speech = withSpeechFallback(failing("primary down"), failing("model missing"), {
      primaryLabel: "a",
      fallbackLabel: "b",
      log: () => {},
    });
    await expect(speech.synthesize("Hi")).rejects.toThrow("model missing");
  });
});

describe("transcription fallback", () => {
  it("transcribes with the fallback when the primary fails", async () => {
    const lines: string[] = [];
    const primary = {
      async transcribe(): Promise<string> {
        throw new Error("OpenAI request failed: HTTP 401");
      },
    };
    const fallback = fakeSpeechToText(["what's the weather"]);
    const stt = withTranscriptionFallback(primary, fallback, {
      primaryLabel: "OpenAI transcription",
      fallbackLabel: "local Parakeet transcription",
      log: (line) => lines.push(line),
    });
    expect(await stt.transcribe(new Int16Array(16))).toBe("what's the weather");
    expect(lines[0]).toContain("using the local Parakeet transcription for now");
  });
});
