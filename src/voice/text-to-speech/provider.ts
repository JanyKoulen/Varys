import type { FetchLike } from "../../core/http.js";
import type { TextToSpeech } from "../../core/providers.js";
import type { VoiceProvider } from "../provider.js";

export interface KokoroEngine {
  readonly sampleRate: number;
  /**
   * Calls `onAudio` once per generated sentence and resolves when the text is done, or as soon
   * as `onAudio` returns false: nothing more is generated then.
   */
  generate(
    text: string,
    speakerId: number,
    speed: number,
    onAudio: (samples: Float32Array) => boolean,
  ): Promise<void>;
}

/** Stand-ins for what a voice reaches for, for tests. */
export interface TextToSpeechDependencies {
  fetch?: FetchLike;
  loadKokoroEngine?: (modelDir: string, voice: string) => Promise<KokoroEngine>;
}

/** A voice Varys can speak with. The ones it knows are listed in `providers.ts`. */
export interface TextToSpeechProvider<Settings = unknown>
  extends VoiceProvider<Settings, TextToSpeech, TextToSpeechDependencies> {
  /**
   * For a cloud voice: what makes it sound different, such as its model and voice. Short
   * sentences said in it are then kept, also on disk, and play at once the next time.
   */
  sameVoice?(settings: Settings): string;
}
