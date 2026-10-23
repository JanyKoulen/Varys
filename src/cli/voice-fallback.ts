import type { AudioChunk, AudioStream, SpeechToText, TextToSpeech } from "../core/providers.js";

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
 * wrong. Errors before the first audio chunk switch to the fallback; errors after that end the
 * sentence, since half of it has already been spoken.
 */
export function withSpeechFallback(
  primary: TextToSpeech,
  fallback: TextToSpeech,
  options: FallbackOptions,
): TextToSpeech {
  const state = createSwitch(options);

  async function* guarded(
    stream: AudioStream,
    text: string,
    signal: AbortSignal | undefined,
  ): AudioStream {
    const iterator = stream[Symbol.asyncIterator]();
    let first: IteratorResult<AudioChunk>;
    try {
      first = await iterator.next();
    } catch (error) {
      if (signal?.aborted === true) return;
      state.failed(error);
      yield* await fallback.synthesize(text, undefined, signal);
      return;
    }
    if (first.done) {
      return;
    }
    yield first.value;
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      yield next.value;
    }
  }

  return {
    async synthesize(text, voice, signal) {
      if (state.useFallback()) {
        return fallback.synthesize(text, undefined, signal);
      }
      try {
        return guarded(await primary.synthesize(text, voice, signal), text, signal);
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
