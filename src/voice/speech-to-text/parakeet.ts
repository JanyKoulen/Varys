import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { defined } from "../../core/defined.js";
import { writePrivateFile } from "../../core/files.js";
import { requireModel } from "../../core/model-store.js";
import type { SpeechToText } from "../../core/providers.js";
import { pcm16ToFloat } from "../audio.js";
import { optionalStringList, VoiceConfigError } from "../config-values.js";
import { parakeetModel } from "../model-catalog.js";
import { sharedEngine } from "../shared-engine.js";
import { loadSherpa } from "../sherpa.js";
import type { ParakeetEngine, SpeechToTextProvider } from "./provider.js";

export interface ParakeetSpeechToTextSettings {
  /**
   * Words Parakeet would otherwise mishear, such as names: "Varys" came out as "Veres" or
   * "varies" without it. They are favoured while decoding, not swapped in afterwards.
   */
  keywords: string[];
}

export interface ParakeetSpeechToTextOptions extends ParakeetSpeechToTextSettings {
  modelsDir: string;
  loadEngine?: (modelDir: string, keywords: readonly string[]) => Promise<ParakeetEngine>;
}

function createParakeetSpeechToText(options: ParakeetSpeechToTextOptions): SpeechToText {
  const load = options.loadEngine ?? loadParakeetEngine;
  const engine = sharedEngine(() =>
    requireModel(options.modelsDir, parakeetModel).then((dir) => load(dir, options.keywords)),
  );
  return {
    async transcribe(audio) {
      if (audio.length === 0) return "";
      const samples = pcm16ToFloat(audio);
      return (await engine.run((ready) => ready.transcribe(samples))).trim();
    },
  };
}

/** Parakeet transcription, on this computer: `"provider": "parakeet"`. */
export const parakeetSpeechToText: SpeechToTextProvider<ParakeetSpeechToTextSettings> = {
  name: "parakeet",
  title: "Parakeet",
  about: "accurate in English, works offline",
  models: [parakeetModel],
  settings(section, { path }) {
    const keywords = optionalStringList(section.keywords, `${path}.keywords`) ?? ["Varys"];
    // sherpa-onnx splits phrases on "/" and reads a word starting with ":" as a score.
    if (keywords.some((keyword) => /[/\r\n]|(?:^|\s):/.test(keyword))) {
      throw new VoiceConfigError(
        `${path}.keywords must not contain "/", line breaks or words starting with ":"`,
      );
    }
    return { keywords };
  },
  create: (settings, { modelsDir }, { loadParakeetEngine }) =>
    createParakeetSpeechToText({
      ...settings,
      modelsDir,
      ...defined({ loadEngine: loadParakeetEngine }),
    }),
};

/**
 * How strongly the keywords are favoured. Tried on 288 spoken clips in eight voices: with none,
 * "Varys" came through in 7 of 72; at 2, in 68 of 72, and 1 of 216 sentences without the name
 * changed ("Ferris wheel"). At 1.5 it was 62 of 72; at 3, 71 of 72, but "Ferris" became "Varys"
 * 7 times in 8.
 */
const keywordScore = 2;

/** A Parakeet transducer in `modelDir`, favouring `keywords` by `score` when there are any. */
export async function loadParakeetEngine(
  modelDir: string,
  keywords: readonly string[],
  score = keywordScore,
): Promise<ParakeetEngine> {
  const favoured = keywords.length > 0;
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
      ...(favoured ? { modelingUnit: "bpe", bpeVocab: await bpeVocab(modelDir) } : {}),
    },
    // Keywords need beam search; it costs about a tenth more time than the greedy search.
    ...(favoured
      ? { decodingMethod: "modified_beam_search", maxActivePaths: 4, hotwordsScore: score }
      : {}),
  });
  const hotwords = keywords.join("/");
  return {
    async transcribe(samples) {
      const stream = favoured ? recognizer.createStream(hotwords) : recognizer.createStream();
      stream.acceptWaveform({ samples, sampleRate: 16_000 });
      const result = await recognizer.decodeAsync(stream);
      return result.text;
    },
  };
}

/**
 * The word pieces sherpa-onnx splits keywords into, made once from the model's tokens.txt: the
 * model ships no vocabulary file. A piece's score is minus its id, as sentencepiece scores its
 * pieces, so common pieces win.
 */
export async function bpeVocab(modelDir: string): Promise<string> {
  const path = join(modelDir, "bpe.vocab");
  const made = await access(path).then(
    () => true,
    () => false,
  );
  if (!made) {
    const tokens = await readFile(join(modelDir, "tokens.txt"), "utf8");
    await writePrivateFile(path, vocabFromTokens(tokens));
  }
  return path;
}

/** tokens.txt's "piece id" lines as "piece score" lines. */
function vocabFromTokens(tokens: string): string {
  const lines = tokens
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length === 2)
    .map(([piece, id]) => `${piece} ${-Number(id)}`);
  return `${lines.join("\n")}\n`;
}
