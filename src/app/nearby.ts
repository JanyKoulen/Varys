import { defined } from "../core/defined.js";
import type { FetchLike } from "../core/http.js";
import { installModel, isModelInstalled } from "../core/model-store.js";
import { explainNetworkError } from "../setup/network-error.js";
import { nearbySpeechModel } from "../voice/model-catalog.js";
import { createNearbyWords, type NearbyWords } from "../voice/nearby-words.js";

// The small model that hears speech near a device on this computer before any of it goes to a
// transcription in the cloud: loaded on first use, or fetched in the background on an older
// setup. Until it is there, speech without the wake word stays on this computer.

export interface NearbyParts {
  modelsDir: string;
  /** What the model downloads with; a stand-in in tests. */
  fetch?: FetchLike;
  print: (line: string) => void;
  /** Said once the download is over, well or not. */
  log: (line: string) => void;
  /** Stands in for the model in tests. */
  words?: NearbyWords;
}

export async function startNearbyWords(parts: NearbyParts): Promise<NearbyWords> {
  const words = parts.words ?? createNearbyWords({ modelsDir: parts.modelsDir });
  const warm = () => words.warm().catch(() => {});
  if (await isModelInstalled(parts.modelsDir, nearbySpeechModel)) {
    void warm();
    return words;
  }

  let downloading = true;
  parts.print(
    `  Downloading the nearby speech check (${Math.round(nearbySpeechModel.size / 1e6)} MB) in the background…`,
  );
  void installModel(nearbySpeechModel, {
    modelsDir: parts.modelsDir,
    ...defined({ fetch: parts.fetch }),
  })
    .then(() => {
      void warm();
      parts.log("nearby speech check ready: speech without the wake word gets attention again");
    })
    .catch((error: unknown) => {
      const why = explainNetworkError(error, nearbySpeechModel.url);
      parts.log(
        `Varys hears only "Hey Varys" for now: the nearby speech check couldn't download: ${why} (the next \`varys start\` tries again)`,
      );
    })
    .finally(() => {
      downloading = false;
    });
  return {
    async hear(audio) {
      if (downloading) throw new Error("the nearby speech check is still downloading");
      return words.hear(audio);
    },
    warm,
  };
}
