import type { AudioSource, SpeechToText } from "../core/index.js";
import { floatToPcm16, pcm16ToFloat } from "./audio.js";
import type { CommandCaptureSettings, VoiceConfig } from "./config.js";
import { loadSpeechDetectors, type SpeechDetector, type SpeechSegment } from "./speech-detector.js";
import { startsWithWakePhrase, withoutWakePhrase } from "./wake-phrase.js";

const sampleRate = 16_000;
/** The room still echoes the question for a moment after playback ends. */
const playbackTailMs = 750;
const maxAnswerChars = 2000;

/** Reports when Varys's own speech is playing on a device (the sensors hub provides one). */
export interface SpeakingSignal {
  isSpeaking(deviceId: string): boolean;
  onSpeaking(handler: (deviceId: string, speaking: boolean) => void): () => void;
}

export interface AnswerCaptureParts {
  audioSource: AudioSource;
  speechToText: SpeechToText;
  speaking?: SpeakingSignal;
  now?: () => number;
  /** Says why nothing was heard, e.g. a transcription error. */
  log?: (line: string) => void;
}

/**
 * Hears the user's answer to a question an agent asked out loud: the next thing said on the
 * device, without the wake word.
 */
export interface AnswerCapture {
  /**
   * Resolves with the first non-empty transcript heard before the timeout, or "" when nothing
   * was said in time or the signal aborted. Noise that transcribes to nothing is skipped.
   */
  listen(deviceId: string, timeoutMs: number, signal?: AbortSignal): Promise<string>;
  /** True while an answer is awaited on the device, so other listeners can stand aside. */
  isListening(deviceId: string): boolean;
}

export async function createAnswerCapture(
  config: VoiceConfig,
  parts: AnswerCaptureParts,
): Promise<AnswerCapture> {
  const settings = config.settings.commandCapture;
  const createDetector = await loadSpeechDetectors(config.modelsDir, settings);
  return createAnswerCaptureWith({ ...parts, settings, createDetector });
}

function joined(segments: SpeechSegment[]): Float32Array {
  const audio = new Float32Array(segments.reduce((sum, part) => sum + part.samples.length, 0));
  let offset = 0;
  for (const part of segments) {
    audio.set(part.samples, offset);
    offset += part.samples.length;
  }
  return audio;
}

export function createAnswerCaptureWith(
  parts: AnswerCaptureParts & {
    settings: Pick<CommandCaptureSettings, "maxCommandMs">;
    createDetector: () => SpeechDetector;
  },
): AnswerCapture {
  const now = parts.now ?? Date.now;
  const maxSpeech = (parts.settings.maxCommandMs / 1000) * sampleRate;
  const listening = new Map<string, number>();

  const listen = (deviceId: string, timeoutMs: number, signal?: AbortSignal) =>
    new Promise<string>((resolve) => {
      if (signal?.aborted) {
        resolve("");
        return;
      }
      listening.set(deviceId, (listening.get(deviceId) ?? 0) + 1);
      const startedAt = now();
      const detector = parts.createDetector();
      let speech = 0;
      let transcribing = false;
      /** Speech that ended while an earlier segment was being transcribed. */
      const waiting: SpeechSegment[] = [];
      let timedOut = false;
      let done = false;
      /** Audio ignored because the device was playing, to explain an answer that wasn't heard. */
      let skipped = 0;

      const finish = (text: string) => {
        if (done) return;
        done = true;
        unsubscribe();
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const count = (listening.get(deviceId) ?? 1) - 1;
        if (count > 0) listening.set(deviceId, count);
        else listening.delete(deviceId);
        if (text === "" && skipped >= sampleRate) {
          parts.log?.(
            `ignored ${(skipped / sampleRate).toFixed(1)}s of the answer while the device was playing`,
          );
        }
        resolve(text);
      };
      const transcribe = (segments: SpeechSegment[]) => {
        if (segments.length === 0) {
          if (timedOut) finish("");
          return;
        }
        transcribing = true;
        parts.speechToText.transcribe(floatToPcm16(joined(segments))).then(
          (text) => {
            transcribing = false;
            // "Hey Varys, yes" answers the question too.
            const answer = (
              startsWithWakePhrase(text) ? withoutWakePhrase(text) : text.trim()
            ).slice(0, maxAnswerChars);
            if (answer !== "") {
              finish(answer);
              return;
            }
            // A cough or a door transcribes to nothing; the real answer may have started meanwhile.
            const next = waiting.splice(0);
            if (timedOut) next.push(...detector.flush());
            if (next.length > 0 || timedOut) transcribe(next);
          },
          (error: unknown) => {
            parts.log?.(`could not transcribe the answer: ${(error as Error).message}`);
            finish("");
          },
        );
      };
      const onAbort = () => finish("");

      const unsubscribe = parts.audioSource.onAudio(deviceId, (audio) => {
        if (done || timedOut || audio.length === 0) return;
        if (parts.speaking?.isSpeaking(deviceId) === true || now() - startedAt < playbackTailMs) {
          skipped += audio.length;
          return;
        }
        // Audio keeps going to the detector during transcription, so an answer that starts then
        // isn't cut.
        let segments = detector.accept(pcm16ToFloat(audio));
        speech = detector.speaking ? speech + audio.length : 0;
        if (speech >= maxSpeech) {
          speech = 0;
          segments = [...segments, ...detector.flush()];
        }
        if (segments.length === 0) return;
        if (transcribing) waiting.push(...segments);
        else transcribe(segments);
      });
      // An answer still being spoken when time runs out is kept.
      const timer = setTimeout(() => {
        timedOut = true;
        if (!transcribing) transcribe(detector.flush());
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort);
    });

  return {
    listen,
    isListening: (deviceId) => listening.has(deviceId),
  };
}
