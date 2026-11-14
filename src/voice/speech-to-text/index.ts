import type { SpeechToText } from "../../core/providers.js";
import { createProvider, type VoiceConfig } from "../config.js";
import type { SpeechToTextDependencies } from "./provider.js";
import { speechToTextProviders } from "./providers.js";

export type { SpeechToTextDependencies } from "./provider.js";

export function createSpeechToText(
  config: VoiceConfig,
  dependencies: SpeechToTextDependencies = {},
): SpeechToText {
  return createProvider(
    config,
    {
      path: "voice.speechToText",
      what: "speech-to-text",
      noun: "transcription",
      providers: speechToTextProviders,
    },
    config.settings.speechToText,
    dependencies,
  );
}
