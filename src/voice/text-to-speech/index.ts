import type { TextToSpeech } from "../../core/providers.js";
import { createProvider, type VoiceConfig } from "../config.js";
import type { TextToSpeechDependencies } from "./provider.js";
import { textToSpeechProviders } from "./providers.js";

export type { TextToSpeechDependencies } from "./provider.js";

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
