import type { SpeechToText } from "../../core/index.js";
import { type VoiceConfig, VoiceConfigError } from "../config.js";
import type { FetchLike } from "../openai-http.js";
import { createOpenAISpeechToText } from "./openai.js";
import { createParakeetSpeechToText, type ParakeetEngine } from "./parakeet.js";

export interface SpeechToTextDependencies {
  fetch?: FetchLike;
  loadParakeetEngine?: (modelDir: string) => Promise<ParakeetEngine>;
}

export function createSpeechToText(
  config: VoiceConfig,
  dependencies: SpeechToTextDependencies = {},
): SpeechToText {
  const settings = config.settings.speechToText;
  if (settings.provider === "parakeet") {
    return createParakeetSpeechToText({
      modelsDir: config.modelsDir,
      ...(dependencies.loadParakeetEngine === undefined
        ? {}
        : { loadEngine: dependencies.loadParakeetEngine }),
    });
  }
  if (config.openaiApiKey === undefined) {
    throw new VoiceConfigError(
      'OpenAI speech-to-text needs an API key. Set "openai.apiKey" in ~/.varys/config.json or ' +
        'the OPENAI_API_KEY environment variable, or set "voice.speechToText.provider" to "parakeet".',
    );
  }
  return createOpenAISpeechToText({
    ...settings.openai,
    apiKey: config.openaiApiKey,
    ...(dependencies.fetch === undefined ? {} : { fetch: dependencies.fetch }),
  });
}
