import type { VarysPaths } from "../core/paths.js";
import {
  detectorModel,
  ensureModel,
  faceModels,
  isModelInstalled as isVisionModelInstalled,
  parseVisionConfig,
} from "../vision/index.js";
import {
  installModel,
  isModelInstalled,
  keywordSpotterModel,
  kokoroModel,
  type ModelSpec,
  parakeetModel,
  soundTaggerModel,
  speakerModel,
  speechDetectorModel,
} from "../voice/index.js";

export interface ModelInstaller {
  label: string;
  /** Downloads it; does nothing if it is already installed. */
  install(onProgress: (received: number, total: number) => void): Promise<void>;
  installed(): Promise<boolean>;
}

function section(config: unknown, ...keys: string[]): unknown {
  let current = config;
  for (const key of keys) {
    if (typeof current !== "object" || current === null) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/**
 * Every local model, each installed by the module that uses it. Kokoro and Parakeet are
 * installed even with OpenAI voices, so switching to local voices later works offline and
 * without running setup again.
 */
export async function modelInstallers(
  config: unknown,
  paths: VarysPaths,
): Promise<ModelInstaller[]> {
  const voiceModels: [ModelSpec, string][] = [
    [keywordSpotterModel, "wake word"],
    [speechDetectorModel, "speech detector"],
    [speakerModel, "voice recognition"],
    [kokoroModel, "Kokoro voice"],
    [parakeetModel, "Parakeet speech recognition"],
    [soundTaggerModel, "sound detector"],
  ];
  const installers: ModelInstaller[] = voiceModels.map(([spec, label]) => ({
    label: `${label} (${spec.id})`,
    async install(onProgress) {
      await installModel(spec, { modelsDir: paths.models, onProgress });
    },
    installed: () => isModelInstalled(paths.models, spec),
  }));

  const vision = parseVisionConfig(section(config, "vision") ?? {});
  const detector = detectorModel(vision.detector);
  installers.push({
    label: `person detector (${detector.id})`,
    async install(onProgress) {
      await ensureModel(detector, { home: paths.home, onProgress });
    },
    installed: () => isVisionModelInstalled(detector, paths.home),
  });
  if (vision.faces.enabled) {
    for (const spec of faceModels) {
      installers.push({
        label: `face recognition (${spec.id})`,
        async install(onProgress) {
          await ensureModel(spec, { home: paths.home, onProgress });
        },
        installed: () => isVisionModelInstalled(spec, paths.home),
      });
    }
  }
  return installers;
}
