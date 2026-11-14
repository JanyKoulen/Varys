import { elevenlabsTextToSpeech } from "./elevenlabs.js";
import { kokoroTextToSpeech } from "./kokoro.js";
import { openaiTextToSpeech } from "./openai.js";
import type { TextToSpeechProvider } from "./provider.js";

/**
 * The voices Varys can speak with, picked by name in `voice.textToSpeech.provider`. To add one,
 * write it in a file of its own next to these and list it here. The first is the default.
 */
export const textToSpeechProviders: readonly TextToSpeechProvider[] = [
  openaiTextToSpeech,
  kokoroTextToSpeech,
  elevenlabsTextToSpeech,
];

export function findTextToSpeechProvider(name: string): TextToSpeechProvider | undefined {
  return textToSpeechProviders.find((provider) => provider.name === name);
}
