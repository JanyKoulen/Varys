import type { FetchLike } from "../../core/http.js";
import type { SpeechToText } from "../../core/providers.js";
import type { VoiceProvider } from "../provider.js";

export interface ParakeetEngine {
  /** Transcribes mono float samples at 16 kHz. */
  transcribe(samples: Float32Array): Promise<string>;
}

/** Stand-ins for what a transcription reaches for, for tests. */
export interface SpeechToTextDependencies {
  fetch?: FetchLike;
  loadParakeetEngine?: (modelDir: string, keywords: readonly string[]) => Promise<ParakeetEngine>;
}

/** A transcription Varys can hear with. The ones it knows are listed in `providers.ts`. */
export type SpeechToTextProvider<Settings = unknown> = VoiceProvider<
  Settings,
  SpeechToText,
  SpeechToTextDependencies
>;
