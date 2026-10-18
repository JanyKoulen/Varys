export {
  type DetectorConfig,
  detectorConfigSchema,
  parseVisionConfig,
  type VisionConfig,
  visionConfigSchema,
} from "./config.js";
export {
  type ClosablePersonDetector,
  createRfDetrDetector,
  detectorModel,
  loadPersonDetector,
} from "./detector.js";
export {
  type DownloadOptions,
  ensureModel,
  isModelInstalled,
  type ModelId,
  type ModelSpec,
  modelPath,
  models,
} from "./models.js";
