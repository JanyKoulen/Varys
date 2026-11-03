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
  /**
   * Fetched after Varys starts rather than by setup: Varys hears and sees the user without it,
   * and the feature it serves switches on once it is there.
   */
  background: boolean;
  /** How big the download is. */
  bytes: number;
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

/** Which voice and transcription the config picks; OpenAI's unless it says otherwise. */
export function voiceProviders(config: unknown): { textToSpeech: string; speechToText: string } {
  const provider = (key: string) => {
    const value = section(config, "voice", key, "provider");
    return typeof value === "string" ? value : "openai";
  };
  return { textToSpeech: provider("textToSpeech"), speechToText: provider("speechToText") };
}

/**
 * The local models this config needs, each installed by the module that uses it. The Kokoro
 * voice and Parakeet transcription are only for local voices (620 MB), so a user of OpenAI's
 * voices never downloads them.
 */
export async function modelInstallers(
  config: unknown,
  paths: VarysPaths,
): Promise<ModelInstaller[]> {
  const providers = voiceProviders(config);
  const voiceModels: [ModelSpec, string, boolean][] = [
    [keywordSpotterModel, "wake word", false],
    [speechDetectorModel, "speech detector", false],
    [speakerModel, "voice recognition", false],
    ...(providers.textToSpeech === "kokoro"
      ? [[kokoroModel, "Kokoro voice", false] as [ModelSpec, string, boolean]]
      : []),
    ...(providers.speechToText === "parakeet"
      ? [[parakeetModel, "Parakeet speech recognition", false] as [ModelSpec, string, boolean]]
      : []),
    [soundTaggerModel, "sound detector", true],
  ];
  const installers: ModelInstaller[] = voiceModels.map(([spec, label, background]) => ({
    label: `${label} (${spec.id})`,
    background,
    bytes: spec.size,
    async install(onProgress) {
      await installModel(spec, { modelsDir: paths.models, onProgress });
    },
    installed: () => isModelInstalled(paths.models, spec),
  }));

  const vision = parseVisionConfig(section(config, "vision") ?? {});
  const detector = detectorModel(vision.detector);
  installers.push({
    label: `person detector (${detector.id})`,
    background: false,
    bytes: detector.bytes,
    async install(onProgress) {
      await ensureModel(detector, { home: paths.home, onProgress });
    },
    installed: () => isVisionModelInstalled(detector, paths.home),
  });
  if (vision.faces.enabled) {
    for (const spec of faceModels) {
      installers.push({
        label: `face recognition (${spec.id})`,
        background: true,
        bytes: spec.bytes,
        async install(onProgress) {
          await ensureModel(spec, { home: paths.home, onProgress });
        },
        installed: () => isVisionModelInstalled(spec, paths.home),
      });
    }
  }
  return installers;
}
