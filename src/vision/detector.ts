import type { PersonDetector } from "../core/index.js";
import type { DetectorConfig } from "./config.js";
import { decodeJpeg } from "./image.js";
import { isModelInstalled, type ModelSpec, modelPath, models } from "./models.js";
import { loadOnnxModel, type ModelRunner } from "./onnx.js";
import { personScore, toModelInput } from "./rf-detr.js";

export interface ClosablePersonDetector extends PersonDetector {
  close(): Promise<void>;
}

export function createRfDetrDetector(
  runner: ModelRunner,
  options: { threshold: number },
): ClosablePersonDetector {
  return {
    async detect(frame) {
      const input = toModelInput(decodeJpeg(frame));
      const score = personScore(await runner.run(input));
      return { person: score >= options.threshold, score };
    },
    close: () => runner.close(),
  };
}

export function detectorModel(config: DetectorConfig): ModelSpec {
  switch (config.provider) {
    case "rf-detr-nano":
      return config.model === "fp32" ? models["rf-detr-nano"] : models["rf-detr-nano-int8"];
  }
}

/** Loads the configured detector. The model must already be downloaded (see `ensureModel`). */
export async function loadPersonDetector(
  config: DetectorConfig,
  options: { home?: string } = {},
): Promise<ClosablePersonDetector> {
  switch (config.provider) {
    case "rf-detr-nano": {
      const spec = detectorModel(config);
      if (!(await isModelInstalled(spec, options.home))) {
        throw new Error(`The ${spec.id} model is not installed. Run setup to download it.`);
      }
      const runner = await loadOnnxModel(modelPath(spec, options.home), {
        threads: config.threads,
      });
      return createRfDetrDetector(runner, { threshold: config.threshold });
    }
  }
}
