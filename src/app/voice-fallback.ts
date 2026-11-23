import type { AudioChunk, AudioStream, SpeechToText, TextToSpeech } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { SpeechStalled } from "../voice/audio.js";

// Keeps Varys speaking and hearing when a cloud voice or transcription fails: the local one takes
// over at once, and the cloud one is tried again after a while.

export interface FallbackOptions {
  /** e.g. "OpenAI voice" and "local Kokoro voice", used in the log line. */
  primaryLabel: string;
  fallbackLabel: string;
  log: (line: string) => void;
  /** After a failure, how long to stay on the fallback before trying the primary again. */
  retryAfterMs?: number;
  now?: () => number;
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
          `${options.primaryLabel} failed (${errorMessage(error)}); using the ${options.fallbackLabel} for now`,
        );
      }
      fallbackUntil = now() + retryAfterMs;
    },
  };
}

/** Conversational speech says at most about this many characters a second; slower is safer. */
const slowCharsPerSecond = 10;
/** Playback starts early only with at least this much of a sentence's audio in hand. */
const minLeadSeconds = 0.5;
/**
 * Playback starts early once the rest of the sentence should arrive in this share of the time
 * the audio in hand takes to play, so it never runs dry partway through.
 */
const safetyShare = 0.5;

/** Seconds of audio in a chunk. */
const secondsOf = (chunk: AudioChunk) =>
  chunk.samples.length / Math.max(1, chunk.channels) / chunk.sampleRate;

/**
 * Speech that keeps working when the cloud voice doesn't, so Varys can still say what went
 * wrong. A sentence plays once it is all there, or earlier once the audio arrives so far ahead
 * of real time that the rest is sure to be in before what is in hand has played, so a slow
 * download never stutters. If the cloud voice fails before any of a sentence played, the whole
 * sentence is said in the fallback voice instead.
 */
export function withSpeechFallback(
  primary: TextToSpeech,
  fallback: TextToSpeech,
  options: FallbackOptions,
): TextToSpeech {
  const state = createSwitch(options);
  const clock = options.now ?? Date.now;

  /**
   * Reads the primary's audio right away, while earlier sentences are still playing, and
   * hands it over once it is all there or safely ahead.
   */
  function ahead(stream: AudioStream, text: string, signal: AbortSignal | undefined): AudioStream {
    const chunks: AudioChunk[] = [];
    let finished = false;
    let failure: unknown;
    let wake = () => {};
    let firstAt: number | undefined;
    let firstSeconds = 0;
    let seconds = 0;
    const expected = text.length / slowCharsPerSecond;
    void (async () => {
      try {
        for await (const chunk of stream) {
          const at = clock();
          if (firstAt === undefined) {
            firstAt = at;
            firstSeconds = secondsOf(chunk);
          }
          seconds += secondsOf(chunk);
          chunks.push(chunk);
          wake();
        }
      } catch (error) {
        failure = error;
      }
      finished = true;
      wake();
    })();

    /** The rest of the sentence will be in well before the audio in hand has played. */
    const safe = () => {
      if (firstAt === undefined || seconds < minLeadSeconds) return false;
      const elapsed = (clock() - firstAt) / 1000;
      // How fast audio arrives, after the first chunk, in seconds of audio per second.
      const rate = elapsed <= 0 ? 0 : (seconds - firstSeconds) / elapsed;
      if (rate <= 1) return false;
      return Math.max(0, expected - seconds) / rate <= safetyShare * seconds;
    };
    const next = () =>
      new Promise<void>((resolve) => {
        wake = resolve;
      });

    return (async function* () {
      while (!finished && !safe()) await next();
      if (failure !== undefined) {
        if (signal?.aborted === true) return;
        if (failure instanceof SpeechStalled) {
          // A slow moment, not an outage: only this sentence changes voice.
          options.log(
            `${options.primaryLabel} stalled partway through a sentence; said it in the ${options.fallbackLabel}`,
          );
        } else {
          state.failed(failure);
        }
        yield* await fallback.synthesize(text, undefined, signal);
        return;
      }
      let played = 0;
      for (;;) {
        while (played < chunks.length) {
          const chunk = chunks[played++];
          if (chunk !== undefined) yield chunk;
        }
        if (finished) break;
        await next();
      }
      if (failure !== undefined && signal?.aborted !== true) {
        // Already partly said: the rest of this sentence is lost, the next one goes on.
        options.log(
          `${options.primaryLabel} stopped partway through a sentence it had started saying`,
        );
      }
    })();
  }

  return {
    async synthesize(text, voice, signal) {
      if (state.useFallback()) {
        return fallback.synthesize(text, undefined, signal);
      }
      try {
        return ahead(await primary.synthesize(text, voice, signal), text, signal);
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
