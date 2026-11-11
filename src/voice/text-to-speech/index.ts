import type { TextToSpeech } from "../../core/index.js";
import { providerContext, type VoiceConfig, VoiceConfigError } from "../config.js";
import { isLocal } from "../provider.js";
import {
  findTextToSpeechProvider,
  type TextToSpeechDependencies,
  textToSpeechProviders,
} from "./providers.js";

export type { TextToSpeechDependencies } from "./providers.js";

export function createTextToSpeech(
  config: VoiceConfig,
  dependencies: TextToSpeechDependencies = {},
): TextToSpeech {
  const choice = config.settings.textToSpeech;
  const provider = findTextToSpeechProvider(choice.provider);
  if (provider === undefined) {
    throw new VoiceConfigError(`There is no voice called "${choice.provider}".`);
  }
  return provider.create(
    choice.providers[provider.name],
    providerContext(config, provider, {
      path: "voice.textToSpeech",
      what: "text-to-speech",
      ...localChoice(),
    }),
    dependencies,
  );
}

function localChoice(): { local?: string } {
  const local = textToSpeechProviders.find(isLocal);
  return local === undefined ? {} : { local: local.name };
}
