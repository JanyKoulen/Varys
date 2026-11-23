import { defined } from "../core/defined.js";
import { installModel, isModelInstalled, type ModelSpec } from "../core/model-store.js";
import type { VarysPaths } from "../core/paths.js";
import { isRecord } from "../core/unknown.js";
import { parseVisionConfig } from "../vision/config.js";
import { detectorModel } from "../vision/detector.js";
import {
  ensureModel,
  faceModels,
  isModelInstalled as isVisionModelInstalled,
} from "../vision/models.js";
import { pickedProviders } from "../voice/config.js";
import {
  keywordSpotterModel,
  nearbySpeechModel,
  soundTaggerModel,
  speakerModel,
  speechDetectorModel,
} from "../voice/model-catalog.js";
import { isLocal } from "../voice/provider.js";
import { explainNetworkError } from "./network-error.js";

export interface ModelInstaller {
  label: string;
  /**
   * Fetched after Varys starts rather than by setup: Varys hears and sees the user without it,
   * and the feature it serves switches on once it is there.
   */
  background: boolean;
  /** How big the download is. */
  bytes: number;
  /** Downloads it; does nothing if it is already installed. Gives up when `signal` aborts. */
  install(
    onProgress: (received: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  installed(): Promise<boolean>;
}

/**
 * What Varys needs to hear "Hey Varys" and the words after it, by their installers' names: the
 * transcription's own models too when it runs on this computer.
 */
export function hearingModels(config: unknown): string[] {
  const ears = pickedProviders(config).speechToText;
  return [
    "wake word",
    "speech detector",
    ...(ears?.models === undefined ? [] : [`${ears.title} speech recognition`]),
  ];
}

/** Runs a download, failing with why in words the user can act on. */
async function plainly(url: string, download: () => Promise<unknown>): Promise<void> {
  try {
    await download();
  } catch (error) {
    throw new Error(explainNetworkError(error, url), { cause: error });
  }
}

function section(config: unknown, ...keys: string[]): unknown {
  let current = config;
  for (const key of keys) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

/**
 * The local models this config needs, each installed by the module that uses it. A local voice
 * or transcription's models (620 MB for Kokoro and Parakeet) are only fetched when it is picked,
 * so a user of a cloud voice never downloads them. With a cloud transcription, a small one
 * (104 MB) hears speech near a device first, so only what may be for Varys leaves the computer.
 */
export async function modelInstallers(
  config: unknown,
  paths: VarysPaths,
): Promise<ModelInstaller[]> {
  const { textToSpeech: voice, speechToText: ears } = pickedProviders(config);
  const local = (models: readonly ModelSpec[] | undefined, label: string) =>
    (models ?? []).map((spec): [ModelSpec, string, boolean] => [spec, label, false]);
  const voiceModels: [ModelSpec, string, boolean][] = [
    [keywordSpotterModel, "wake word", false],
    [speechDetectorModel, "speech detector", false],
    [speakerModel, "voice recognition", false],
    ...local(voice?.models, `${voice?.title} voice`),
    ...local(ears?.models, `${ears?.title} speech recognition`),
    // Speech near a device is heard here first, so only what may be for Varys reaches the cloud.
    ...(ears !== undefined &&
    !isLocal(ears) &&
    section(config, "conversation", "attention") !== false
      ? local([nearbySpeechModel], "nearby speech check")
      : []),
    [soundTaggerModel, "sound detector", true],
  ];
  const installers: ModelInstaller[] = voiceModels.map(([spec, label, background]) => ({
    label: `${label} (${spec.id})`,
    background,
    bytes: spec.size,
    install: (onProgress, signal) =>
      plainly(spec.url, () =>
        installModel(spec, {
          modelsDir: paths.models,
          onProgress,
          ...defined({ signal }),
        }),
      ),
    installed: () => isModelInstalled(paths.models, spec),
  }));

  const vision = parseVisionConfig(section(config, "vision") ?? {});
  const detector = detectorModel(vision.detector);
  installers.push({
    label: `person detector (${detector.id})`,
    background: false,
    bytes: detector.bytes,
    install: (onProgress, signal) =>
      plainly(detector.url, () =>
        ensureModel(detector, {
          home: paths.home,
          onProgress,
          ...defined({ signal }),
        }),
      ),
    installed: () => isVisionModelInstalled(detector, paths.home),
  });
  if (vision.faces.enabled) {
    for (const spec of faceModels) {
      installers.push({
        label: `face recognition (${spec.id})`,
        background: true,
        bytes: spec.bytes,
        install: (onProgress, signal) =>
          plainly(spec.url, () =>
            ensureModel(spec, {
              home: paths.home,
              onProgress,
              ...defined({ signal }),
            }),
          ),
        installed: () => isVisionModelInstalled(spec, paths.home),
      });
    }
  }
  return installers;
}
