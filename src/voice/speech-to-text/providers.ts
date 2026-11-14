import type { FetchLike } from "../../core/http.js";
import type { SpeechToText } from "../../core/index.js";
import type { VoiceProvider } from "../provider.js";
import { openaiSpeechToText } from "./openai.js";
import { type ParakeetEngine, parakeetSpeechToText } from "./parakeet.js";

/** Stand-ins for what a transcription reaches for, for tests. */
export interface SpeechToTextDependencies {
  fetch?: FetchLike;
  loadParakeetEngine?: (modelDir: string) => Promise<ParakeetEngine>;
}

export type SpeechToTextProvider<Settings = unknown> = VoiceProvider<
  Settings,
  SpeechToText,
  SpeechToTextDependencies
>;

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
