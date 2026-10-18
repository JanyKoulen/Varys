import type { TextToSpeech } from "../../core/index.js";
import { type VoiceConfig, VoiceConfigError } from "../config.js";
import type { FetchLike } from "../openai-http.js";
import { createKokoroTextToSpeech, type KokoroEngine } from "./kokoro.js";
import { createOpenAITextToSpeech } from "./openai.js";

export interface TextToSpeechDependencies {
  fetch?: FetchLike;
  loadKokoroEngine?: (modelDir: string, voice: string) => Promise<KokoroEngine>;
}

export function createTextToSpeech(
  config: VoiceConfig,
  dependencies: TextToSpeechDependencies = {},
): TextToSpeech {
  const settings = config.settings.textToSpeech;
  if (settings.provider === "kokoro") {
    return createKokoroTextToSpeech({
      ...settings.kokoro,
      modelsDir: config.modelsDir,
      ...(dependencies.loadKokoroEngine === undefined
        ? {}
        : { loadEngine: dependencies.loadKokoroEngine }),
    });
  }
  if (config.openaiApiKey === undefined) {
    throw new VoiceConfigError(
      'OpenAI text-to-speech needs an API key. Set "openai.apiKey" in ~/.varys/config.json or ' +
        'the OPENAI_API_KEY environment variable, or set "voice.textToSpeech.provider" to "kokoro".',
    );
  }
  return createOpenAITextToSpeech({
    ...settings.openai,
    apiKey: config.openaiApiKey,
    ...(dependencies.fetch === undefined ? {} : { fetch: dependencies.fetch }),
  });
}
