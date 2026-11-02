import { describe, expect, it } from "vitest";
import type { AudioChunk, AudioStream, TextToSpeech } from "../../src/core/providers.js";
import { withSpeechCache } from "../../src/voice/text-to-speech/cache.js";

/** A cloud voice that counts what it was asked to say, and can fail partway. */
function countingVoice() {
  const asked: string[] = [];
  let failNext = false;
  const voice: TextToSpeech = {
    async synthesize(text) {
      asked.push(text);
      const fail = failNext;
      failNext = false;
      return (async function* () {
        yield { samples: new Int16Array([text.length]), sampleRate: 24_000, channels: 1 };
        if (fail) throw new Error("connection reset");
        yield { samples: new Int16Array([1]), sampleRate: 24_000, channels: 1 };
      })();
    },
  };
  return {
    voice,
    asked,
    failOnce: () => {
      failNext = true;
    },
  };
}

async function read(stream: AudioStream): Promise<AudioChunk[]> {
  const chunks: AudioChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

describe("short sentences said again", () => {
  it("play from what was kept, without asking the cloud voice again", async () => {
    const t = countingVoice();
    const cached = withSpeechCache(t.voice);
    const first = await read(await cached.synthesize("On it."));
    const again = await read(await cached.synthesize("On  it. "));
    expect(again).toEqual(first);
    expect(t.asked).toEqual(["On it."]);
  });

  it("keeps long sentences, cut-off ones and stopped ones out", async () => {
    const t = countingVoice();
    const cached = withSpeechCache(t.voice, { maxChars: 20 });
    const long = "The forecast says rain from noon until late tonight.";
    await read(await cached.synthesize(long));
    await read(await cached.synthesize(long));

    t.failOnce();
    await expect(read(await cached.synthesize("Okay."))).rejects.toThrow("connection reset");
    await read(await cached.synthesize("Okay."));

    const stop = new AbortController();
    const stream = await cached.synthesize("Sure.", undefined, stop.signal);
    stop.abort();
    await read(stream);
    await read(await cached.synthesize("Sure."));
    expect(t.asked).toEqual([long, long, "Okay.", "Okay.", "Sure.", "Sure."]);
  });

  it("says the common ones ahead, and forgets the least recent when full", async () => {
    const t = countingVoice();
    const cached = withSpeechCache(t.voice, { maxEntries: 2 });
    await cached.warm(["Okay.", "On it."]);
    expect(t.asked).toEqual(["Okay.", "On it."]);
    await read(await cached.synthesize("Okay."));
    await read(await cached.synthesize("Sure."));
    // "On it." was said least recently, so it went.
    await read(await cached.synthesize("Okay."));
    await read(await cached.synthesize("On it."));
    expect(t.asked).toEqual(["Okay.", "On it.", "Sure.", "On it."]);
  });
});
