import type { AudioChunk, AudioStream, SpeechToText, TextToSpeech } from "../core/providers.js";
import { SpeechStalled } from "../voice/audio.js";

export interface FallbackOptions {
  /** e.g. "OpenAI voice" and "local Kokoro voice", used in the log line. */
  primaryLabel: string;
  fallbackLabel: string;
  log: (line: string) => void;
  /** After a failure, how long to stay on the fallback before trying the primary again. */
  retryAfterMs?: number;
  now?: () => number;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Remembers when the primary last failed, and logs each switch once. */
function createSwitch(options: FallbackOptions) {
  const now = options.now ?? Date.now;
  const retryAfterMs = options.retryAfterMs ?? 5 * 60_000;
  let fallbackUntil = 0;
  return {
    useFallback: () => now() < fallbackUntil,
    failed(error: unknown) {
      if (now() >= fallbackUntil) {
        options.log(
          `${options.primaryLabel} failed (${reason(error)}); using the ${options.fallbackLabel} for now`,
        );
      }
      fallbackUntil = now() + retryAfterMs;
    },
  };
}

/**
 * Speech that keeps working when the cloud voice doesn't, so Varys can still say what went
 * wrong. Each sentence is made in full before any of it plays, so a slow download never
 * stutters or cuts a sentence short: if the cloud voice fails at any point, the whole sentence
 * is said in the fallback voice instead.
 */
export function withSpeechFallback(
  primary: TextToSpeech,
  fallback: TextToSpeech,
  options: FallbackOptions,
): TextToSpeech {
  const state = createSwitch(options);

  /**
   * Reads the primary's audio right away, while earlier sentences are still playing, and
   * hands it over once it is all there.
   */
  function whole(stream: AudioStream, text: string, signal: AbortSignal | undefined): AudioStream {
    const made = (async () => {
      const chunks: AudioChunk[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      return chunks;
    })();
    made.catch(() => {});
    return (async function* () {
      let chunks: AudioChunk[];
      try {
        chunks = await made;
      } catch (error) {
        if (signal?.aborted === true) return;
        if (error instanceof SpeechStalled) {
          // A slow moment, not an outage: only this sentence changes voice.
          options.log(
            `${options.primaryLabel} stalled partway through a sentence; said it in the ${options.fallbackLabel}`,
          );
        } else {
          state.failed(error);
        }
        yield* await fallback.synthesize(text, undefined, signal);
        return;
      }
      yield* chunks;
    })();
  }

  return {
    async synthesize(text, voice, signal) {
      if (state.useFallback()) {
        return fallback.synthesize(text, undefined, signal);
      }
      try {
        return whole(await primary.synthesize(text, voice, signal), text, signal);
      } catch (error) {
        if (signal?.aborted === true) throw error;
        state.failed(error);
        return fallback.synthesize(text, undefined, signal);
      }
    },
  };
}

/** Transcription that falls back to a local model when the cloud one fails. */
export function withTranscriptionFallback(
  primary: SpeechToText,
  fallback: SpeechToText,
  options: FallbackOptions,
): SpeechToText {
  const state = createSwitch(options);
  return {
    async transcribe(audio) {
      if (state.useFallback()) {
        return fallback.transcribe(audio);
      }
      try {
        return await primary.transcribe(audio);
      } catch (error) {
        state.failed(error);
        return fallback.transcribe(audio);
      }
    },
  };
}
