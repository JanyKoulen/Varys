import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseVoiceConfig } from "../../src/voice/config.js";
import { parakeetModel } from "../../src/voice/model-catalog.js";
import { createSpeechToText } from "../../src/voice/speech-to-text/index.js";
import type { ParakeetEngine } from "../../src/voice/speech-to-text/parakeet.js";

const fakeKey = "test-key-not-real";
const speech = new Int16Array([0, 16384, -16384, 32767]);

function config(speechToText: Record<string, unknown>, modelsDir = "/home/user/.varys/models") {
  return parseVoiceConfig(
    { openai: { apiKey: fakeKey }, voice: { speechToText } },
    { env: {}, modelsDir },
  );
}

describe("Parakeet speech-to-text", () => {
  let modelsDir: string;

  beforeEach(async () => {
    modelsDir = await mkdtemp(join(tmpdir(), "varys-models-"));
  });

  afterEach(async () => {
    await rm(modelsDir, { recursive: true, force: true });
  });

  it("decodes float samples with the local model", async () => {
    await mkdir(join(modelsDir, parakeetModel.target));
    const received: Float32Array[] = [];
    const loads: string[] = [];
    const engine: ParakeetEngine = {
      async transcribe(samples) {
        received.push(samples);
        return " create a GitHub issue ";
      },
    };
    const stt = createSpeechToText(config({ provider: "parakeet" }, modelsDir), {
      loadParakeetEngine: async (dir) => {
        loads.push(dir);
        return engine;
      },
    });

    expect(await stt.transcribe(speech)).toBe("create a GitHub issue");
    expect(await stt.transcribe(speech)).toBe("create a GitHub issue");

    expect(loads).toEqual([join(modelsDir, parakeetModel.target)]);
    expect(Array.from(received[0] ?? [])).toEqual([0, 0.5, -0.5, 32767 / 32768]);
  });

  it("decodes overlapping requests one at a time", async () => {
    await mkdir(join(modelsDir, parakeetModel.target));
    const events: string[] = [];
    let count = 0;
    const stt = createSpeechToText(config({ provider: "parakeet" }, modelsDir), {
      loadParakeetEngine: async () => ({
        async transcribe() {
          const id = ++count;
          events.push(`start ${id}`);
          await new Promise((resolve) => setTimeout(resolve, 5));
          events.push(`end ${id}`);
          return `utterance ${id}`;
        },
      }),
    });

    const results = await Promise.all([stt.transcribe(speech), stt.transcribe(speech)]);

    expect(results).toEqual(["utterance 1", "utterance 2"]);
    expect(events).toEqual(["start 1", "end 1", "start 2", "end 2"]);
  });

  it("asks the user to run setup when the model is missing", async () => {
    const stt = createSpeechToText(config({ provider: "parakeet" }, modelsDir), {
      loadParakeetEngine: async () => ({ transcribe: async () => "" }),
    });
    await expect(stt.transcribe(speech)).rejects.toThrow("The parakeet model is not installed");
  });
});
