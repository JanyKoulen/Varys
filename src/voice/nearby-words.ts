import { join } from "node:path";
import { requireModel } from "../core/model-store.js";
import type { Pcm16Mono16k } from "../core/providers.js";
import { pcm16ToFloat } from "./audio.js";
import { nearbySpeechModel } from "./model-catalog.js";
import { sharedEngine } from "./shared-engine.js";
import { loadSherpa } from "./sherpa.js";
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

async function loadNearbyEngine(modelDir: string): Promise<ParakeetEngine> {
  const recognizer = await loadSherpa().OfflineRecognizer.createAsync({
    featConfig: { sampleRate: 16_000, featureDim: 80 },
    modelConfig: {
      nemoCtc: { model: join(modelDir, "model.int8.onnx") },
      tokens: join(modelDir, "tokens.txt"),
      numThreads: 2,
    },
  });
  return {
    async transcribe(samples) {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples, sampleRate: 16_000 });
      return (await recognizer.decodeAsync(stream)).text;
    },
  };
}
