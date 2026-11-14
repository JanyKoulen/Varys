import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelInstallError } from "../../src/core/model-store.js";
import { kokoroModel } from "../../src/voice/model-catalog.js";
import { createKokoroTextToSpeech } from "../../src/voice/text-to-speech/kokoro.js";
import type { KokoroEngine } from "../../src/voice/text-to-speech/provider.js";
import { collect } from "./helpers.js";

interface Call {
  text: string;
  speakerId: number;
  speed: number;
}

function fakeEngine(sentences: number[][], calls: Call[] = []): KokoroEngine {
  return {
    sampleRate: 24_000,
    async generate(text, speakerId, speed, onAudio) {
      calls.push({ text, speakerId, speed });
      for (const sentence of sentences) {
        await Promise.resolve();
        onAudio(new Float32Array(sentence));
      }
    },
  };
}

describe("Kokoro text-to-speech", () => {
  let modelsDir: string;

  beforeEach(async () => {
    modelsDir = await mkdtemp(join(tmpdir(), "varys-models-"));
  });

  afterEach(async () => {
    await rm(modelsDir, { recursive: true, force: true });
  });

  async function installFakeModel() {
    await mkdir(join(modelsDir, kokoroModel.target));
  }

  it("streams each sentence as PCM16 using the configured voice and speed", async () => {
    await installFakeModel();
    const calls: Call[] = [];
    const loads: string[] = [];
    const tts = createKokoroTextToSpeech({
      voice: "am_michael",
      speed: 1.1,
      modelsDir,
      loadEngine: async (dir, voice) => {
        loads.push(`${dir}|${voice}`);
        return fakeEngine([[0.5], [-1]], calls);
      },
    });

    const chunks = await collect(await tts.synthesize("Hello. Welcome back."));

    expect(chunks).toEqual([
      { samples: new Int16Array([16384]), sampleRate: 24_000, channels: 1 },
      { samples: new Int16Array([-32768]), sampleRate: 24_000, channels: 1 },
    ]);
    expect(calls).toEqual([{ text: "Hello. Welcome back.", speakerId: 16, speed: 1.1 }]);
    expect(loads).toEqual([`${join(modelsDir, kokoroModel.target)}|am_michael`]);
  });

  it("loads the engine once and accepts a per-call voice", async () => {
    await installFakeModel();
    const calls: Call[] = [];
    let loads = 0;
    const tts = createKokoroTextToSpeech({
      voice: "af_heart",
      speed: 1,
      modelsDir,
      loadEngine: async () => {
        loads++;
        return fakeEngine([[0]], calls);
      },
    });

    await collect(await tts.synthesize("One"));
    await collect(await tts.synthesize("Two", "bf_emma"));

    expect(loads).toBe(1);
    expect(calls.map((call) => call.speakerId)).toEqual([3, 21]);
  });

  it("runs overlapping requests one at a time", async () => {
    await installFakeModel();
    const events: string[] = [];
    const engine: KokoroEngine = {
      sampleRate: 24_000,
      async generate(text, _speakerId, _speed, onAudio) {
        events.push(`start ${text}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        onAudio(new Float32Array([0]));
        events.push(`end ${text}`);
      },
    };
    const tts = createKokoroTextToSpeech({
      voice: "af_heart",
      speed: 1,
      modelsDir,
      loadEngine: async () => engine,
    });

    const [first, second] = await Promise.all([tts.synthesize("A"), tts.synthesize("B")]);
    await Promise.all([collect(first), collect(second)]);

    expect(events).toEqual(["start A", "end A", "start B", "end B"]);
  });

  it("rejects unknown voices before doing any work", async () => {
    expect(() =>
      createKokoroTextToSpeech({
        voice: "nobody",
        speed: 1,
        modelsDir,
        loadEngine: async () => fakeEngine([]),
      }),
    ).toThrow('Unknown Kokoro voice "nobody"');
  });

  it("asks the user to run setup when the model is missing", async () => {
    const tts = createKokoroTextToSpeech({
      voice: "af_heart",
      speed: 1,
      modelsDir,
      loadEngine: async () => fakeEngine([]),
    });
    await expect(tts.synthesize("Hi")).rejects.toThrow(ModelInstallError);
    await expect(tts.synthesize("Hi")).rejects.toThrow('Run "varys setup"');
  });

  it("stops generating once the speech is stopped, so the next speech starts at once", async () => {
    await installFakeModel();
    const generated: string[] = [];
    let next = () => {};
    const engine: KokoroEngine = {
      sampleRate: 24_000,
      async generate(text, _speakerId, _speed, onAudio) {
        for (const sentence of ["one", "two", "three"]) {
          generated.push(`${text} ${sentence}`);
          if (!onAudio(new Float32Array([0]))) return;
          // The next sentence takes a while, as a real one does.
          if (text === "A") await new Promise<void>((resolve) => (next = resolve));
        }
      },
    };
    const tts = createKokoroTextToSpeech({
      voice: "af_heart",
      speed: 1,
      modelsDir,
      loadEngine: async () => engine,
    });
    const stop = new AbortController();
    const first = await tts.synthesize("A", undefined, stop.signal);
    const heard: number[] = [];
    for await (const chunk of first) {
      heard.push(chunk.samples.length);
      stop.abort();
      next();
    }
    await collect(await tts.synthesize("B"));

    expect(heard).toEqual([1]);
    expect(generated).toEqual(["A one", "A two", "B one", "B two", "B three"]);
  });

  it("skips speech stopped while it waited its turn", async () => {
    await installFakeModel();
    const calls: Call[] = [];
    const tts = createKokoroTextToSpeech({
      voice: "af_heart",
      speed: 1,
      modelsDir,
      loadEngine: async () => fakeEngine([[0]], calls),
    });
    const stop = new AbortController();
    const first = tts.synthesize("A");
    const second = tts.synthesize("B", undefined, stop.signal);
    stop.abort();
    expect(await collect(await second)).toEqual([]);
    await collect(await first);
    expect(calls.map((call) => call.text)).toEqual(["A"]);
  });

  it("surfaces engine failures through the audio stream", async () => {
    await installFakeModel();
    const tts = createKokoroTextToSpeech({
      voice: "af_heart",
      speed: 1,
      modelsDir,
      loadEngine: async () => ({
        sampleRate: 24_000,
        generate: async () => {
          throw new Error("synthesis failed");
        },
      }),
    });
    await expect(collect(await tts.synthesize("Hi"))).rejects.toThrow("synthesis failed");
  });
});
