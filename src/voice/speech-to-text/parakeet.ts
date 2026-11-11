import { join } from "node:path";
import type { SpeechToText } from "../../core/index.js";
import { pcm16ToFloat } from "../audio.js";
import { parakeetModel } from "../model-catalog.js";
import { requireModel } from "../model-store.js";
import { loadSherpa } from "../sherpa.js";
import type { SpeechToTextProvider } from "./providers.js";

export interface ParakeetEngine {
  /** Transcribes mono float samples at 16 kHz. */
  transcribe(samples: Float32Array): Promise<string>;
}

export interface ParakeetSpeechToTextOptions {
  modelsDir: string;
  loadEngine?: (modelDir: string) => Promise<ParakeetEngine>;
}

export function createParakeetSpeechToText(options: ParakeetSpeechToTextOptions): SpeechToText {
  const load = options.loadEngine ?? loadParakeetEngine;
  let engine: Promise<ParakeetEngine> | undefined;
  // One native recognizer is shared, so utterances are decoded one after another.
  let previous: Promise<unknown> = Promise.resolve();

  const getEngine = () => {
    if (engine === undefined) {
      engine = requireModel(options.modelsDir, parakeetModel).then(load);
      engine.catch(() => {
        engine = undefined;
      });
    }
    return engine;
  };

  return {
    async transcribe(audio) {
      if (audio.length === 0) return "";
      const ready = await getEngine();
      const run = previous.then(() => ready.transcribe(pcm16ToFloat(audio)));
      previous = run.catch(() => undefined);
      return (await run).trim();
    },
  };
}

/** Parakeet transcription, on this computer: `"provider": "parakeet"`. It has no settings. */
export const parakeetSpeechToText: SpeechToTextProvider<Record<string, never>> = {
  name: "parakeet",
  title: "Parakeet",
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
