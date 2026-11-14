import { openaiSpeechToText } from "./openai.js";
import { parakeetSpeechToText } from "./parakeet.js";
import type { SpeechToTextProvider } from "./provider.js";

/**
 * The transcriptions Varys can hear with, picked by name in `voice.speechToText.provider`. To
 * add one, write it in a file of its own next to these and list it here. The first is the
 * default.
 */
export const speechToTextProviders: readonly SpeechToTextProvider[] = [
  openaiSpeechToText,
  parakeetSpeechToText,
];

export function findSpeechToTextProvider(name: string): SpeechToTextProvider | undefined {
  return speechToTextProviders.find((provider) => provider.name === name);
}
