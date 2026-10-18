import type { AudioSource, Pcm16Mono16k } from "../core/index.js";

export interface MicDiagnosticsOptions {
  /** Periodic level and speech segments. The silence warning is logged either way. */
  verbose: boolean;
  log: (line: string) => void;
  warn: (line: string) => void;
  nameOf: (deviceId: string) => string;
  /** How often to report the loudest level seen. Defaults to 5 s. */
  levelIntervalMs?: number;
  /** Warn once after this much continuous silence. Defaults to 30 s. */
  silenceMs?: number;
  /** Root-mean-square at or below this counts as silence. */
  silenceRms?: number;
  /** Root-mean-square at or above this counts as speech. */
  speechRms?: number;
  /** Ignore speech shorter than this. */
  minSpeechMs?: number;
  /** Quiet time that ends a speech segment. */
  hangoverMs?: number;
  now?: () => number;
}

export interface MicDiagnostics {
  observe(deviceId: string, audio: Pcm16Mono16k): void;
  forget(deviceId: string): void;
}

const sampleRate = 16_000;

interface DeviceState {
  /** When the current run of silence started, if the latest audio was silent. */
  silentSince: number | undefined;
  warned: boolean;
  windowStarted: number;
  peak: number;
  speaking: boolean;
  speechSamples: number;
  hangoverSamples: number;
}

/**
 * Reports what each microphone is actually sending: a level every few seconds, each stretch of
 * speech, and one warning when a device stays silent. Listening can fail because the samples
 * never arrive or because nothing is said about them; this makes the second case visible.
 */
export function createMicDiagnostics(options: MicDiagnosticsOptions): MicDiagnostics {
  const verbose = options.verbose;
  const levelIntervalMs = options.levelIntervalMs ?? 5000;
  const silenceMs = options.silenceMs ?? 30_000;
  const silenceRms = options.silenceRms ?? 0.003;
  const speechRms = options.speechRms ?? 0.015;
  const minSpeechSamples = Math.round(((options.minSpeechMs ?? 300) / 1000) * sampleRate);
  const hangoverSamples = Math.round(((options.hangoverMs ?? 400) / 1000) * sampleRate);
  const now = options.now ?? Date.now;
  const devices = new Map<string, DeviceState>();

  const levelLine = (deviceId: string, peak: number) => {
    const name = options.nameOf(deviceId);
    if (peak < 1e-4) return `microphone ${name}: silent`;
    return `microphone ${name}: ${(20 * Math.log10(peak)).toFixed(0)} dBFS`;
  };

  return {
    observe(deviceId, audio) {
      if (audio.length === 0) return;
      const time = now();
      const rms = rootMeanSquare(audio);
      let state = devices.get(deviceId);
      if (state === undefined) {
        state = {
          silentSince: undefined,
          warned: false,
          windowStarted: time,
          peak: 0,
          speaking: false,
          speechSamples: 0,
          hangoverSamples: 0,
        };
        devices.set(deviceId, state);
      }
      state.peak = Math.max(state.peak, rms);

      if (verbose && time - state.windowStarted >= levelIntervalMs) {
        options.log(levelLine(deviceId, state.peak));
        state.peak = 0;
        state.windowStarted = time;
      }

      if (rms <= silenceRms) {
        state.silentSince ??= time;
        if (!state.warned && time - state.silentSince >= silenceMs) {
          state.warned = true;
          options.warn(
            `${options.nameOf(deviceId)}'s microphone has been silent for 30s. Check that it is selected and unmuted.`,
          );
        }
      } else {
        state.silentSince = undefined;
      }

      if (!verbose) return;
      if (rms >= speechRms) {
        if (!state.speaking) {
          state.speaking = true;
          state.speechSamples = 0;
        }
        state.speechSamples += state.hangoverSamples + audio.length;
        state.hangoverSamples = 0;
        return;
      }
      if (!state.speaking) return;
      state.hangoverSamples += audio.length;
      if (state.hangoverSamples < hangoverSamples) return;
      if (state.speechSamples >= minSpeechSamples) {
        const seconds = (state.speechSamples / sampleRate).toFixed(1);
        options.log(`speech on ${options.nameOf(deviceId)}, ${seconds}s`);
      }
      state.speaking = false;
      state.speechSamples = 0;
      state.hangoverSamples = 0;
    },
    forget(deviceId) {
      devices.delete(deviceId);
    },
  };
}

/** Feeds a copy of each microphone chunk to `diagnostics` before the real listener. */
export function observeMicrophones(source: AudioSource, diagnostics: MicDiagnostics): AudioSource {
  return {
    onAudio(deviceId, handler) {
      const stop = source.onAudio(deviceId, (audio) => {
        diagnostics.observe(deviceId, audio);
        handler(audio);
      });
      return () => {
        stop();
        diagnostics.forget(deviceId);
      };
    },
  };
}

function rootMeanSquare(samples: Int16Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const value = (samples[i] ?? 0) / 0x8000;
    sum += value * value;
  }
  return Math.sqrt(sum / samples.length);
}
