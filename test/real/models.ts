import { mkdir, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { installModel, isModelInstalled, type ModelSpec } from "../../src/core/model-store.js";
import {
  keywordSpotterModel,
  kokoroModel,
  nearbySpeechModel,
  parakeetModel,
  soundTaggerModel,
  speakerModel,
  speechDetectorModel,
} from "../../src/voice/model-catalog.js";

/** Every model the real voice tests load, about 810 MB to download once. */
export const realModels: readonly ModelSpec[] = [
  kokoroModel,
  parakeetModel,
  nearbySpeechModel,
  keywordSpotterModel,
  speechDetectorModel,
  soundTaggerModel,
  speakerModel,
];

/**
 * Where the real tests keep their models: VARYS_TEST_MODELS, or a cache folder of their own. A
 * model already in Varys's own models folder is linked rather than downloaded again.
 */
export function realModelsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.VARYS_TEST_MODELS || join(homedir(), ".cache", "varys", "test-models");
}

export async function installRealModels(
  modelsDir: string,
  log: (line: string) => void,
  installed = join(homedir(), ".varys", "models"),
): Promise<void> {
  await mkdir(modelsDir, { recursive: true });
  for (const spec of realModels) {
    if (await isModelInstalled(modelsDir, spec)) continue;
    if (await isModelInstalled(installed, spec)) {
      await symlink(join(installed, spec.target), join(modelsDir, spec.target));
      continue;
    }
    log(`downloading the ${spec.id} model (${Math.round(spec.size / 1e6)} MB)`);
    await installModel(spec, { modelsDir });
  }
}
