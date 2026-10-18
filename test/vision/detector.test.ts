import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseVisionConfig } from "../../src/vision/config.js";
import {
  createRfDetrDetector,
  detectorModel,
  loadPersonDetector,
} from "../../src/vision/detector.js";
import { encodeJpeg } from "../../src/vision/image.js";
import { models } from "../../src/vision/models.js";
import type { FloatTensor, ModelRunner } from "../../src/vision/onnx.js";
import { gradientImage } from "./fixtures.js";

function fakeRunner(personLogit: number) {
  const inputs: FloatTensor[] = [];
  let closed = false;
  const runner: ModelRunner = {
    async run(input) {
      inputs.push(input);
      const data = new Float32Array(300 * 91).fill(-10);
      data[42 * 91 + 1] = personLogit;
      return { logits: { data, dims: [1, 300, 91] } };
    },
    async close() {
      closed = true;
    },
  };
  return { runner, inputs, isClosed: () => closed };
}

const frame = encodeJpeg(gradientImage(160, 120), 80);

describe("createRfDetrDetector", () => {
  it("reports a person above the threshold", async () => {
    const { runner, inputs } = fakeRunner(3);
    const detector = createRfDetrDetector(runner, { threshold: 0.5 });
    const result = await detector.detect(frame);
    expect(result.person).toBe(true);
    expect(result.score).toBeCloseTo(1 / (1 + Math.exp(-3)), 6);
    expect(inputs[0]?.dims).toEqual([1, 3, 384, 384]);
  });

  it("reports no person below the threshold", async () => {
    const detector = createRfDetrDetector(fakeRunner(0).runner, { threshold: 0.6 });
    expect(await detector.detect(frame)).toEqual({ person: false, score: 0.5 });
  });

  it("closes the model", async () => {
    const fake = fakeRunner(0);
    await createRfDetrDetector(fake.runner, { threshold: 0.5 }).close();
    expect(fake.isClosed()).toBe(true);
  });
});

describe("loadPersonDetector", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-detector-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("asks for setup when the model is missing", async () => {
    const { detector } = parseVisionConfig({});
    await expect(loadPersonDetector(detector, { home })).rejects.toThrow(/not installed/);
  });

  it("picks the model file from the config", () => {
    expect(detectorModel(parseVisionConfig({}).detector)).toBe(models["rf-detr-nano-int8"]);
    const fp32 = parseVisionConfig({ detector: { provider: "rf-detr-nano", model: "fp32" } });
    expect(detectorModel(fp32.detector)).toBe(models["rf-detr-nano"]);
  });
});
