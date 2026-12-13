import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { nearbySpeechModel } from "../../src/voice/model-catalog.js";
import { createNearbyWords } from "../../src/voice/nearby-words.js";

let modelsDir: string;

beforeEach(async () => {
  modelsDir = await mkdtemp(join(tmpdir(), "varys-nearby-words-"));
});
afterEach(async () => {
  await rm(modelsDir, { recursive: true, force: true });
});

it("hears float samples with the model on this computer, loaded once", async () => {
  const dir = join(modelsDir, nearbySpeechModel.target);
  await mkdir(dir, { recursive: true });
  for (const [name, size] of Object.entries(nearbySpeechModel.files ?? {})) {
    // Each file its own size, without writing it all out.
    await writeFile(join(dir, name), "");
    await truncate(join(dir, name), size);
  }
  const loads: string[] = [];
  const received: Float32Array[] = [];
  const words = createNearbyWords({
    modelsDir,
    loadEngine: async (modelDir) => {
      loads.push(modelDir);
      return {
        transcribe: async (samples) => {
          received.push(samples);
          return " berries play some jazz ";
        },
      };
    },
  });
  await words.warm();
  expect(await words.hear(new Int16Array([0, 16384]))).toBe("berries play some jazz");
  expect(await words.hear(new Int16Array(0))).toBe("");
  expect(loads).toEqual([dir]);
  expect(Array.from(received[0] ?? [])).toEqual([0, 0.5]);
});

it("rejects until the model is downloaded", async () => {
  const words = createNearbyWords({ modelsDir });
  await expect(words.hear(new Int16Array(160))).rejects.toThrow("not installed");
});
