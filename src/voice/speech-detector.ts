import { requireModel } from "../core/model-store.js";
import type { CommandCaptureSettings } from "./config.js";
import { speechDetectorModel } from "./model-catalog.js";
import { loadSherpa } from "./sherpa.js";

export interface SpeechSegment {
  /** Position of the first sample, counted from the first sample the detector was given. */
  start: number;
  samples: Float32Array;
}

/** Finds stretches of speech in 16 kHz audio and reports each one once a pause ends it. */
export interface SpeechDetector {
  /** Returns the speech segments that ended within this audio. */
  accept(samples: Float32Array): SpeechSegment[];
  /** True while the detector is inside a stretch of speech. */
  readonly speaking: boolean;
  /** Ends any speech in progress and returns it. */
  flush(): SpeechSegment[];
}

const windowSize = 512;

/** Loads Silero VAD once and returns a factory for independent detectors. */
export async function loadSpeechDetectors(
  modelsDir: string,
  settings: CommandCaptureSettings,
): Promise<() => SpeechDetector> {
  const model = await requireModel(modelsDir, speechDetectorModel);
  const sherpa = loadSherpa();
  return () => {
    const vad = new sherpa.Vad(
      {
        sileroVad: {
          model,
          threshold: 0.5,
          minSilenceDuration: settings.pauseMs / 1000,
          minSpeechDuration: 0.25,
          maxSpeechDuration: settings.maxCommandMs / 1000,
          windowSize,
        },
        sampleRate: 16_000,
        numThreads: 1,
      },
      Math.ceil(settings.maxCommandMs / 1000) + 5,
    );
    let pending = new Float32Array(0);
    const drain = () => {
      const segments: SpeechSegment[] = [];
      while (!vad.isEmpty()) {
        const { start, samples } = vad.front(false);
        segments.push({ start, samples });
        vad.pop();
      }
      return segments;
    };
    return {
      get speaking() {
        return vad.isDetected();
      },
      accept(samples) {
        const data = new Float32Array(pending.length + samples.length);
        data.set(pending, 0);
        data.set(samples, pending.length);
        let offset = 0;
        for (; offset + windowSize <= data.length; offset += windowSize) {
          vad.acceptWaveform(data.subarray(offset, offset + windowSize));
        }
        pending = data.slice(offset);
        return drain();
      },
      flush() {
        vad.flush();
        return drain();
      },
    };
  };
}
