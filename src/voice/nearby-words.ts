import { requireModel } from "../core/model-store.js";
import type { Pcm16Mono16k } from "../core/providers.js";
import { pcm16ToFloat } from "./audio.js";
import { nearbySpeechModel } from "./model-catalog.js";
import { sharedEngine } from "./shared-engine.js";
import { loadParakeetEngine } from "./speech-to-text/parakeet.js";
import type { ParakeetEngine } from "./speech-to-text/provider.js";

/**
 * Words heard near a device, on this computer: a small English model hears speech outside a
 * conversation first, so only speech that may be for Varys goes on to a transcription in the
 * cloud. It mishears more than the cloud does, Varys's name above all, so it only decides
 * whether to ask the cloud, never what was said.
 */
export interface NearbyWords {
  /** Rejects while the model isn't downloaded yet, or can't be loaded. */
  hear(audio: Pcm16Mono16k): Promise<string>;
  /** Loads the model now, so the first speech heard doesn't wait about a second for it. */
  warm(): Promise<void>;
}

export interface NearbyWordsOptions {
  modelsDir: string;
  loadEngine?: (modelDir: string) => Promise<ParakeetEngine>;
}

export function createNearbyWords(options: NearbyWordsOptions): NearbyWords {
  const load = options.loadEngine ?? loadNearbyEngine;
  const engine = sharedEngine(() =>
    requireModel(options.modelsDir, nearbySpeechModel).then((dir) => load(dir)),
  );
  return {
    async hear(audio) {
      if (audio.length === 0) return "";
      const samples = pcm16ToFloat(audio);
      return (await engine.run((ready) => ready.transcribe(samples))).trim();
    },
    async warm() {
      await engine.ready();
    },
  };
}

/**
 * How strongly the model expects Varys's name, which it otherwise mishears when said fast. Tried
 * on 540 clips of "Varys, …" in ten voices, at up to 1.6 times normal speed, with and without TV
 * talk behind: 521 went on to the cloud, against 498 before; at the fastest, 168 of 180 against
 * 151. Of 1,320 sentences with words that sound like the name, such as "various" or "Barry's",
 * 15 more went on, where the name still has to be heard. It takes about 12 ms more a sentence.
 */
const nameScore = 3;

function loadNearbyEngine(modelDir: string): Promise<ParakeetEngine> {
  return loadParakeetEngine(modelDir, ["Varys"], nameScore);
}
