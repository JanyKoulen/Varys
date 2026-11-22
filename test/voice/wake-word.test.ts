import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WakeDetection } from "../../src/core/providers.js";
import { parseVoiceConfig } from "../../src/voice/config.js";
import { keywordSpotterModel } from "../../src/voice/model-catalog.js";
import {
  createWakeWord,
  createWakeWordWithEngine,
  type KeywordSpotterEngine,
  wakePhraseKeywords,
} from "../../src/voice/wake-word.js";

/** Reports the wake phrase whenever a chunk starts with the marker sample 32767. */
function markerEngine(streams: Float32Array[][] = []): KeywordSpotterEngine {
  return {
    createStream() {
      const received: Float32Array[] = [];
      streams.push(received);
      return {
        accept(samples) {
          received.push(samples);
          return { wake: samples[0] === 32767 / 32768 };
        },
      };
    },
  };
}

const wake = new Int16Array([32767, 0, 0]);
const quiet = new Int16Array([0, 0, 0]);

function clock(start = Date.parse("2026-10-18T08:00:00.000Z")) {
  let time = start;
  return {
    now: () => new Date(time),
    advance: (ms: number) => {
      time += ms;
    },
  };
}

describe("wake word", () => {
  it("reports the device and time of each wake", () => {
    const time = clock();
    const wakeWord = createWakeWordWithEngine(markerEngine(), { now: time.now });
    const wakes: WakeDetection[] = [];
    wakeWord.onWake((detection) => wakes.push(detection));

    wakeWord.accept("laptop-mic", quiet);
    wakeWord.accept("laptop-mic", wake);

    expect(wakes).toEqual([{ deviceId: "laptop-mic", at: "2026-10-18T08:00:00.000Z" }]);
  });

  it("keeps a separate stream per device", () => {
    const streams: Float32Array[][] = [];
    const wakeWord = createWakeWordWithEngine(markerEngine(streams));
    wakeWord.accept("laptop-mic", quiet);
    wakeWord.accept("phone", quiet);
    wakeWord.accept("laptop-mic", quiet);
    expect(streams.map((stream) => stream.length)).toEqual([2, 1]);
  });

  it("ignores repeat detections during the cooldown", () => {
    const time = clock();
    const wakeWord = createWakeWordWithEngine(markerEngine(), { now: time.now, cooldownMs: 1000 });
    const wakes: string[] = [];
    wakeWord.onWake((detection) => wakes.push(detection.at));

    wakeWord.accept("laptop-mic", wake);
    time.advance(500);
    wakeWord.accept("laptop-mic", wake);
    time.advance(600);
    wakeWord.accept("laptop-mic", wake);

    expect(wakes).toEqual(["2026-10-18T08:00:00.000Z", "2026-10-18T08:00:01.100Z"]);
  });

  it("stops notifying after unsubscribe and isolates failing handlers", () => {
    const errors: unknown[] = [];
    const wakeWord = createWakeWordWithEngine(markerEngine(), {
      cooldownMs: 0,
      onHandlerError: (error) => errors.push(error),
    });
    const seen: string[] = [];
    wakeWord.onWake(() => {
      throw new Error("handler broke");
    });
    const unsubscribe = wakeWord.onWake((detection) => seen.push(detection.deviceId));

    wakeWord.accept("laptop-mic", wake);
    unsubscribe();
    wakeWord.accept("laptop-mic", wake);

    expect(seen).toEqual(["laptop-mic"]);
    expect(errors).toHaveLength(2);
  });

  it("starts a fresh stream after a device is forgotten", () => {
    const streams: Float32Array[][] = [];
    const wakeWord = createWakeWordWithEngine(markerEngine(streams));
    wakeWord.accept("phone", quiet);
    wakeWord.forget("phone");
    wakeWord.accept("phone", quiet);
    expect(streams).toHaveLength(2);
  });

  it("builds the keyword list from the configured threshold and boost", () => {
    expect(wakePhraseKeywords({ threshold: 0.3, boost: 1.5, gain: 1 })).toBe(
      [
        "▁HE Y ▁VA RY S :1.5 #0.3 @hey_varys",
        "▁HE Y ▁VA RI S :1.5 #0.3 @hey_varys",
        "▁HE Y ▁ VER IES :1.5 #0.3 @hey_varys",
        "▁HE Y ▁VA R IES :1.5 #0.3 @hey_varys",
        "▁HI ▁VA RY S :1.5 #0.3 @hi_varys",
        "▁HI ▁VA RI S :1.5 #0.3 @hi_varys",
        "▁HI ▁ VER IES :1.5 #0.3 @hi_varys",
        "▁HI ▁VA R IES :1.5 #0.3 @hi_varys",
        "▁OKAY ▁VA RY S :1.5 #0.3 @okay_varys",
        "▁OKAY ▁VA RI S :1.5 #0.3 @okay_varys",
        "▁OKAY ▁ VER IES :1.5 #0.3 @okay_varys",
        "▁OKAY ▁VA R IES :1.5 #0.3 @okay_varys",
        "▁VA RY S :1.5 #0.3 @varys",
        "▁VA RI S :1.5 #0.3 @varys",
        "▁ VER IES :1.5 #0.3 @varys",
        "▁VA R IES :1.5 #0.3 @varys",
        "",
      ].join("\n"),
    );
  });

  it("reports a near-miss score without waking, and not again until the interval passes", () => {
    const time = clock();
    const near = new Int16Array([16000, 0, 0]);
    const misses: string[] = [];
    const wakeWord = createWakeWordWithEngine(scoringEngine(), {
      now: time.now,
      nearMissIntervalMs: 1000,
      onNearMiss: (detection) => misses.push(`${detection.phrase} ${detection.score}`),
    });

    wakeWord.accept("laptop-mic", near);
    time.advance(400);
    wakeWord.accept("laptop-mic", near);
    time.advance(700);
    wakeWord.accept("laptop-mic", near);

    expect(misses).toEqual(["hey varys 0.08", "hey varys 0.08"]);
  });
});

/** Wakes on 32767 and reports a near-miss on 16000. */
function scoringEngine(): KeywordSpotterEngine {
  return {
    createStream() {
      return {
        accept(samples) {
          if (samples[0] === 32767 / 32768) return { wake: true, phrase: "hey varys" };
          if (samples[0] === 16000 / 32768)
            return { wake: false, score: 0.08, phrase: "hey varys" };
          return { wake: false };
        },
      };
    },
  };
}

/** The wake-word model as setup leaves it: its files there, each its own size. */
async function installSpotter(modelsDir: string): Promise<void> {
  const dir = join(modelsDir, keywordSpotterModel.target);
  await mkdir(dir);
  for (const [name, size] of Object.entries(keywordSpotterModel.files ?? {})) {
    await writeFile(join(dir, name), "");
    await truncate(join(dir, name), size);
  }
}

describe("createWakeWord", () => {
  let modelsDir: string;

  beforeEach(async () => {
    modelsDir = await mkdtemp(join(tmpdir(), "varys-models-"));
  });

  afterEach(async () => {
    await rm(modelsDir, { recursive: true, force: true });
  });

  it("loads the spotter from the installed model with the configured settings", async () => {
    await installSpotter(modelsDir);
    const config = parseVoiceConfig(
      { voice: { wakeWord: { threshold: 0.4 } } },
      { env: {}, modelsDir },
    );
    const loads: unknown[] = [];
    await createWakeWord(
      config,
      {},
      {
        loadEngine: async (dir, settings, options) => {
          loads.push({ dir, settings, nearMiss: options.nearMiss === true });
          return markerEngine();
        },
      },
    );
    expect(loads).toEqual([
      {
        dir: join(modelsDir, keywordSpotterModel.target),
        settings: { threshold: 0.4, boost: 2, gain: 2 },
        nearMiss: false,
      },
    ]);
  });

  it("loads near-miss detectors when a listener is set", async () => {
    await installSpotter(modelsDir);
    const config = parseVoiceConfig({}, { env: {}, modelsDir });
    const flags: boolean[] = [];
    await createWakeWord(
      config,
      { onNearMiss: () => {} },
      {
        loadEngine: async (_dir, _settings, options) => {
          flags.push(options.nearMiss === true);
          return markerEngine();
        },
      },
    );
    expect(flags).toEqual([true]);
  });

  it("asks the user to run setup when the model is missing", async () => {
    const config = parseVoiceConfig({}, { env: {}, modelsDir });
    await expect(createWakeWord(config)).rejects.toThrow("The wake-word model is not installed");
  });
});
