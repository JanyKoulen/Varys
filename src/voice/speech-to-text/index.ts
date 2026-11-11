import type { SpeechToText } from "../../core/index.js";
import { providerContext, type VoiceConfig, VoiceConfigError } from "../config.js";
import { isLocal } from "../provider.js";
import {
  findSpeechToTextProvider,
  type SpeechToTextDependencies,
  speechToTextProviders,
} from "./providers.js";

export type { SpeechToTextDependencies } from "./providers.js";

export function createSpeechToText(
  config: VoiceConfig,
  dependencies: SpeechToTextDependencies = {},
): SpeechToText {
  const choice = config.settings.speechToText;
  const provider = findSpeechToTextProvider(choice.provider);
  if (provider === undefined) {
    throw new VoiceConfigError(`There is no transcription called "${choice.provider}".`);
  }
  return provider.create(
    choice.providers[provider.name],
    providerContext(config, provider, {
      path: "voice.speechToText",
      what: "speech-to-text",
      ...localChoice(),
    }),
    dependencies,
  );
}

function localChoice(): { local?: string } {
  const local = speechToTextProviders.find(isLocal);
  return local === undefined ? {} : { local: local.name };
}
