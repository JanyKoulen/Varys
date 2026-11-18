import { join } from "node:path";
import { requireModel } from "../../core/model-store.js";
import type { SpeechToText } from "../../core/providers.js";
import { pcm16ToFloat } from "../audio.js";
import { parakeetModel } from "../model-catalog.js";
import { sharedEngine } from "../shared-engine.js";
import { loadSherpa } from "../sherpa.js";
import type { ParakeetEngine, SpeechToTextProvider } from "./provider.js";

export interface ParakeetSpeechToTextOptions {
  modelsDir: string;
  loadEngine?: (modelDir: string) => Promise<ParakeetEngine>;
}

export function createParakeetSpeechToText(options: ParakeetSpeechToTextOptions): SpeechToText {
  const load = options.loadEngine ?? loadParakeetEngine;
  const engine = sharedEngine(() => requireModel(options.modelsDir, parakeetModel).then(load));
  return {
    async transcribe(audio) {
      if (audio.length === 0) return "";
      const samples = pcm16ToFloat(audio);
      return (await engine.run((ready) => ready.transcribe(samples))).trim();
    },
  };
}

/** Parakeet transcription, on this computer: `"provider": "parakeet"`. It has no settings. */
export const parakeetSpeechToText: SpeechToTextProvider<Record<string, never>> = {
  name: "parakeet",
  title: "Parakeet",
  about: "accurate in English, works offline",
  models: [parakeetModel],
  settings: () => ({}),
  create: (_settings, { modelsDir }, { loadParakeetEngine }) =>
    createParakeetSpeechToText({
      modelsDir,
      ...(loadParakeetEngine === undefined ? {} : { loadEngine: loadParakeetEngine }),
    }),
};

async function loadParakeetEngine(modelDir: string): Promise<ParakeetEngine> {
  const recognizer = await loadSherpa().OfflineRecognizer.createAsync({
    featConfig: { sampleRate: 16_000, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: join(modelDir, "encoder.int8.onnx"),
        decoder: join(modelDir, "decoder.int8.onnx"),
        joiner: join(modelDir, "joiner.int8.onnx"),
      },
      tokens: join(modelDir, "tokens.txt"),
      modelType: "nemo_transducer",
      numThreads: 2,
    },
  });
  return {
    async transcribe(samples) {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples, sampleRate: 16_000 });
      const result = await recognizer.decodeAsync(stream);
      return result.text;
    },
  };
}
