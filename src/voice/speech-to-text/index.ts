import type { SpeechToText } from "../../core/index.js";
import { createProvider, type VoiceConfig } from "../config.js";
import { type SpeechToTextDependencies, speechToTextProviders } from "./providers.js";

export type { SpeechToTextDependencies } from "./providers.js";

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
