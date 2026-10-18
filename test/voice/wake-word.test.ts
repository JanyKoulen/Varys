import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WakeDetection } from "../../src/core/index.js";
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
          return samples[0] === 32767 / 32768;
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
    expect(wakePhraseKeywords({ threshold: 0.3, boost: 1.5 })).toBe(
      "▁HE Y ▁VA RY S :1.5 #0.3 @HEY_VARYS\n▁HE Y ▁VA RI S :1.5 #0.3 @HEY_VARYS\n",
    );
  });
});

describe("createWakeWord", () => {
  let modelsDir: string;

  beforeEach(async () => {
    modelsDir = await mkdtemp(join(tmpdir(), "varys-models-"));
  });

  afterEach(async () => {
    await rm(modelsDir, { recursive: true, force: true });
  });

  it("loads the spotter from the installed model with the configured settings", async () => {
    await mkdir(join(modelsDir, keywordSpotterModel.target));
    const config = parseVoiceConfig(
      { voice: { wakeWord: { threshold: 0.4 } } },
      { env: {}, modelsDir },
    );
    const loads: unknown[] = [];
    await createWakeWord(
      config,
      {},
      {
        loadEngine: async (dir, settings) => {
          loads.push({ dir, settings });
          return markerEngine();
        },
      },
    );
    expect(loads).toEqual([
      { dir: join(modelsDir, keywordSpotterModel.target), settings: { threshold: 0.4, boost: 2 } },
    ]);
  });

  it("asks the user to run setup when the model is missing", async () => {
    const config = parseVoiceConfig({}, { env: {}, modelsDir });
    await expect(createWakeWord(config)).rejects.toThrow("The wake-word model is not installed");
  });
});
