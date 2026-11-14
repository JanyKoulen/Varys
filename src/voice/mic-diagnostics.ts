import type { AudioSource, Pcm16Mono16k } from "../core/providers.js";
import { rms } from "./audio.js";

export interface MicDiagnosticsOptions {
  /** Periodic level and speech segments. The silence warning is logged either way. */
  verbose: boolean;
  log: (line: string) => void;
  warn: (line: string) => void;
  nameOf: (deviceId: string) => string;
  /** How often to report the loudest level seen. Defaults to 5 s. */
  levelIntervalMs?: number;
  /**
   * Warn once after this much continuous silence, from a microphone that has sent no sound
   * yet, or that sends nothing but zeros, as a muted one does. Defaults to 30 s.
   */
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
  /** When the current run of nothing but zeros started, as a muted microphone sends. */
  zeroSince: number | undefined;
  /**
   * It has sent sound as loud as speech: it works, so a quiet spell after is a quiet room, not a
   * muted microphone.
   */
  heardSound: boolean;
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
      const level = rms(audio);
      let state = devices.get(deviceId);
      if (state === undefined) {
        state = {
          silentSince: undefined,
          zeroSince: undefined,
          heardSound: false,
          warned: false,
          windowStarted: time,
          peak: 0,
          speaking: false,
          speechSamples: 0,
          hangoverSamples: 0,
        };
        devices.set(deviceId, state);
      }
      state.peak = Math.max(state.peak, level);

      if (verbose && time - state.windowStarted >= levelIntervalMs) {
        options.log(levelLine(deviceId, state.peak));
        state.peak = 0;
        state.windowStarted = time;
      }

      if (level >= speechRms) state.heardSound = true;
      if (level <= silenceRms) state.silentSince ??= time;
      else state.silentSince = undefined;
      if (onlyZeros(audio)) state.zeroSince ??= time;
      else state.zeroSince = undefined;
      // A quiet room is quiet: only a microphone that never sent a sound, or that sends nothing
      // at all, is worth a word.
      const silentLong = state.silentSince !== undefined && time - state.silentSince >= silenceMs;
      const zeroLong = state.zeroSince !== undefined && time - state.zeroSince >= silenceMs;
      if (!state.warned && ((silentLong && !state.heardSound) || zeroLong)) {
        state.warned = true;
        const seconds = Math.round(silenceMs / 1000);
        options.warn(
          `${options.nameOf(deviceId)}'s microphone has sent no sound for ${seconds}s. If you have been talking, check that it is selected and unmuted.`,
        );
      }

      if (!verbose) return;
      if (level >= speechRms) {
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

/**
 * Feeds a copy of each microphone chunk to `diagnostics` before the real listeners. Several
 * listeners can hear one device at once, e.g. the conversation and an agent's question: the
 * device is observed once, and forgotten only when the last of them stops.
 */
export function observeMicrophones(source: AudioSource, diagnostics: MicDiagnostics): AudioSource {
  const observed = new Map<string, { listeners: number; stop: () => void }>();
  return {
    onAudio(deviceId, handler) {
      const device = observed.get(deviceId) ?? {
        listeners: 0,
        stop: source.onAudio(deviceId, (audio) => diagnostics.observe(deviceId, audio)),
      };
      observed.set(deviceId, device);
      device.listeners += 1;
      const stop = source.onAudio(deviceId, handler);
      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        stop();
        device.listeners -= 1;
        if (device.listeners > 0) return;
        device.stop();
        observed.delete(deviceId);
        diagnostics.forget(deviceId);
      };
    },
  };
}

/** Nothing but zeros, or next to it: no sound at all, as a muted microphone sends. */
function onlyZeros(samples: Int16Array): boolean {
  for (const value of samples) {
    if (value > 1 || value < -1) return false;
  }
  return true;
}
