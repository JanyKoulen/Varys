import type { TextToSpeech } from "../../core/index.js";
import { createProvider, type VoiceConfig } from "../config.js";
import { type TextToSpeechDependencies, textToSpeechProviders } from "./providers.js";

export type { TextToSpeechDependencies } from "./providers.js";

export function createTextToSpeech(
  config: VoiceConfig,
  dependencies: TextToSpeechDependencies = {},
): TextToSpeech {
  return createProvider(
    config,
    {
      path: "voice.textToSpeech",
      what: "text-to-speech",
      noun: "voice",
      providers: textToSpeechProviders,
    },
    config.settings.textToSpeech,
    dependencies,
  );
}
