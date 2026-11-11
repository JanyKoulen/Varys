import { join } from "node:path";
import type { AudioChunk, TextToSpeech } from "../../core/index.js";
import { createAsyncQueue } from "../async-queue.js";
import { floatToPcm16 } from "../audio.js";
import { optionalNumber, optionalString } from "../config-values.js";
import { kokoroModel } from "../model-catalog.js";
import { requireModel } from "../model-store.js";
import { loadSherpa } from "../sherpa.js";
import { kokoroSpeakerId } from "./kokoro-voices.js";
import type { TextToSpeechProvider } from "./providers.js";

export interface KokoroTextToSpeechSettings {
  voice: string;
  speed: number;
}

export interface KokoroEngine {
  readonly sampleRate: number;
  /** Calls `onAudio` once per generated sentence and resolves when the text is done. */
  generate(
    text: string,
    speakerId: number,
    speed: number,
    onAudio: (samples: Float32Array) => void,
  ): Promise<void>;
}

export interface KokoroTextToSpeechOptions extends KokoroTextToSpeechSettings {
  modelsDir: string;
  loadEngine?: (modelDir: string, voice: string) => Promise<KokoroEngine>;
}

export function createKokoroTextToSpeech(options: KokoroTextToSpeechOptions): TextToSpeech {
  const defaultSpeaker = kokoroSpeakerId(options.voice);
  const load = options.loadEngine ?? loadKokoroEngine;
  let engine: Promise<KokoroEngine> | undefined;
  // One native engine is shared, so requests are synthesized one after another.
  let previous: Promise<unknown> = Promise.resolve();

  const getEngine = () => {
    if (engine === undefined) {
      engine = requireModel(options.modelsDir, kokoroModel).then((dir) => load(dir, options.voice));
      engine.catch(() => {
        engine = undefined;
      });
    }
    return engine;
  };

  return {
    async synthesize(text, voice, signal) {
      const speaker = voice === undefined ? defaultSpeaker : kokoroSpeakerId(voice);
      const ready = await getEngine();
      const queue = createAsyncQueue<AudioChunk>();
      signal?.addEventListener("abort", () => queue.end(), { once: true });
      const run = previous.then(async () => {
        // Stopped while waiting its turn: skip it, so the next speech isn't held up.
        if (signal?.aborted === true) return;
        await ready.generate(text, speaker, options.speed, (samples) => {
          queue.push({
            samples: floatToPcm16(samples),
            sampleRate: ready.sampleRate,
            channels: 1,
          });
        });
      });
      previous = run.catch(() => undefined);
      run.then(
        () => queue.end(),
        (error: unknown) => queue.fail(error),
      );
      return queue;
    },
  };
}

/** The Kokoro voice, on this computer: `"provider": "kokoro"`. */
export const kokoroTextToSpeech: TextToSpeechProvider<KokoroTextToSpeechSettings> = {
  name: "kokoro",
  title: "Kokoro",
  models: [kokoroModel],
  settings: (section, { path }) => ({
    voice: optionalString(section.voice, `${path}.voice`) ?? "af_heart",
    speed: optionalNumber(section.speed, `${path}.speed`, { min: 0.5, max: 2 }) ?? 1,
  }),
  create: (settings, { modelsDir }, { loadKokoroEngine }) =>
    createKokoroTextToSpeech({
      ...settings,
      modelsDir,
      ...(loadKokoroEngine === undefined ? {} : { loadEngine: loadKokoroEngine }),
    }),
};

async function loadKokoroEngine(modelDir: string, voice: string): Promise<KokoroEngine> {
  const english = voice.startsWith("b") ? "lexicon-gb-en.txt" : "lexicon-us-en.txt";
  const tts = await loadSherpa().OfflineTts.createAsync({
    model: {
      kokoro: {
        model: join(modelDir, "model.int8.onnx"),
        voices: join(modelDir, "voices.bin"),
        tokens: join(modelDir, "tokens.txt"),
        dataDir: join(modelDir, "espeak-ng-data"),
        dictDir: join(modelDir, "dict"),
        lexicon: [join(modelDir, english), join(modelDir, "lexicon-zh.txt")].join(","),
      },
      numThreads: 2,
    },
    // One sentence per callback lets playback start before the whole text is synthesized.
    maxNumSentences: 1,
  });
  return {
    sampleRate: tts.sampleRate,
    async generate(text, speakerId, speed, onAudio) {
      await tts.generateAsync({
        text,
        sid: speakerId,
        speed,
        onProgress: (info) => {
          onAudio(info.samples);
          return 1;
        },
      });
    },
  };
}
