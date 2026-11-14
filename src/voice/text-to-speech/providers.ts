import type { FetchLike } from "../../core/http.js";
import type { TextToSpeech } from "../../core/index.js";
import type { VoiceProvider } from "../provider.js";
import { elevenlabsTextToSpeech } from "./elevenlabs.js";
import { type KokoroEngine, kokoroTextToSpeech } from "./kokoro.js";
import { openaiTextToSpeech } from "./openai.js";

/** Stand-ins for what a voice reaches for, for tests. */
export interface TextToSpeechDependencies {
  fetch?: FetchLike;
  loadKokoroEngine?: (modelDir: string, voice: string) => Promise<KokoroEngine>;
}

export interface TextToSpeechProvider<Settings = unknown>
  extends VoiceProvider<Settings, TextToSpeech, TextToSpeechDependencies> {
  /**
   * For a cloud voice: what makes it sound different, such as its model and voice. Short
   * sentences said in it are then kept, also on disk, and play at once the next time.
   */
  sameVoice?(settings: Settings): string;
}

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
