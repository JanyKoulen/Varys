import { mkdtemp, readdir, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioChunk, AudioStream, TextToSpeech } from "../../src/core/providers.js";
import { Secret } from "../../src/voice/secret.js";
import { createSpeechStore, withSpeechCache } from "../../src/voice/text-to-speech/cache.js";
import { createOpenAITextToSpeech } from "../../src/voice/text-to-speech/openai.js";
import { fakeFetch } from "./helpers.js";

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

  it("asks again for one whose download went quiet before its end, instead of replaying it cut short", async () => {
    vi.useFakeTimers();
    try {
      // 0.6 s of "Okay, I stopped.", then the connection goes quiet without ending.
      const quiet = () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(24_000 * 2 * 0.6));
            },
          }),
        );
      const fetch = fakeFetch(quiet(), quiet());
      const cached = withSpeechCache(
        createOpenAITextToSpeech({
          apiKey: new Secret("sk-test"),
          model: "gpt-4o-mini-tts",
          voice: "marin",
          fetch,
        }),
      );
      for (let time = 0; time < 2; time++) {
        const playing = read(await cached.synthesize("Okay, I stopped."));
        await vi.advanceTimersByTimeAsync(3500);
        await playing;
      }
      expect(fetch.requests).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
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

describe("short sentences kept on disk", () => {
  const dirs: string[] = [];
  const tempDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), "varys-speech-"));
    dirs.push(dir);
    return join(dir, "speech");
  };
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });
  const samplesOf = (chunks: AudioChunk[]) => chunks.flatMap((chunk) => [...chunk.samples]);

  it("play at once after a restart, without asking the cloud voice", async () => {
    const dir = await tempDir();
    const before = countingVoice();
    // The cache writes in the background; the test waits for that write, however long it takes.
    const store = createSpeechStore(dir, { voice: "a" });
    const writes: Promise<void>[] = [];
    const first = withSpeechCache(before.voice, {
      store: {
        read: (key) => store.read(key),
        write: (key, chunks) => {
          const writing = store.write(key, chunks);
          writes.push(writing);
          return writing;
        },
      },
    });
    const said = await read(await first.synthesize("On it."));
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    await Promise.all(writes);

    const after = countingVoice();
    const again = withSpeechCache(after.voice, { store: createSpeechStore(dir, { voice: "a" }) });
    await again.warm(["On it."]);
    const replayed = await read(await again.synthesize("On it."));
    expect(after.asked).toEqual([]);
    expect(samplesOf(replayed)).toEqual(samplesOf(said));
    expect(replayed[0]).toMatchObject({ sampleRate: 24_000, channels: 1 });

    // Another voice, or other instructions for it, says it afresh.
    const other = countingVoice();
    const otherStore = createSpeechStore(dir, { voice: "b" });
    const changed = withSpeechCache(other.voice, {
      store: {
        read: (key) => otherStore.read(key),
        write: (key, chunks) => {
          const writing = otherStore.write(key, chunks);
          writes.push(writing);
          return writing;
        },
      },
    });
    await read(await changed.synthesize("On it."));
    expect(other.asked).toEqual(["On it."]);
    // Its own copy is written in the background too: done before the folder is cleaned up.
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    await Promise.all(writes);
  });

  it("are written whole, for the user only, with no temporary file left over", async () => {
    const dir = await tempDir();
    const store = createSpeechStore(dir, { voice: "a" });
    const pieces: AudioChunk[] = [
      { samples: Int16Array.of(1, -2, 32_767), sampleRate: 24_000, channels: 1 },
      { samples: Int16Array.of(-32_768), sampleRate: 24_000, channels: 1 },
    ];
    await store.write("Okay.", pieces);
    const names = await readdir(dir);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/\.pcm$/);
    if (process.platform !== "win32") {
      expect((await stat(join(dir, names[0] ?? ""))).mode & 0o777).toBe(0o600);
    }
    expect(samplesOf((await store.read("Okay.")) ?? [])).toEqual([1, -2, 32_767, -32_768]);
  });

  it("forget the least recently said once there are too many", async () => {
    const dir = await tempDir();
    const store = createSpeechStore(dir, { voice: "a", maxFiles: 2 });
    const chunk = (n: number): AudioChunk => ({
      samples: Int16Array.of(n),
      sampleRate: 24_000,
      channels: 1,
    });
    await store.write("one", [chunk(1)]);
    await store.write("two", [chunk(2)]);
    // Both were said a minute ago; then "two" is said again.
    const old = new Date(Date.now() - 60_000);
    for (const name of await readdir(dir)) await utimes(join(dir, name), old, old);
    await store.read("two");
    // Reading marks it as just said, in the background.
    await vi.waitFor(async () => {
      const times = await Promise.all(
        (await readdir(dir)).map(async (name) => (await stat(join(dir, name))).mtimeMs),
      );
      expect(Math.max(...times)).toBeGreaterThan(old.getTime() + 30_000);
    });
    await store.write("three", [chunk(3)]);
    expect(await readdir(dir)).toHaveLength(2);
    expect(await store.read("one")).toBeUndefined();
    expect(samplesOf((await store.read("two")) ?? [])).toEqual([2]);
    expect(samplesOf((await store.read("three")) ?? [])).toEqual([3]);
  });
});
