import type {
  AudioSource,
  Pcm16Mono16k,
  SpeechToText,
  Unsubscribe,
  UserSaid,
  WakeDetection,
} from "../core/index.js";
import { floatToPcm16, pcm16ToFloat } from "./audio.js";
import type { CommandCaptureSettings, VoiceConfig } from "./config.js";
import { loadSpeechDetectors, type SpeechDetector, type SpeechSegment } from "./speech-detector.js";
import type { LocalWakeWord } from "./wake-word.js";

const sampleRate = 16_000;
/**
 * Audio from just before the wake is kept so the transcript includes the whole wake phrase and
 * any words spoken while the wake word detector was still deciding. The phrase is then removed.
 */
const preRollMs = 1500;
const maxTranscriptChars = 2000;
/**
 * Wakes are ignored for a moment after Varys stops speaking: the room echoes, and a phone's
 * microphone audio arrives later than the speaker played it.
 */
const playbackTailMs = 750;

/** Reports when Varys's own speech is playing on a device (the sensors hub provides one). */
export interface SpeakingSignal {
  isSpeaking(deviceId: string): boolean;
  onSpeaking(handler: (deviceId: string, speaking: boolean) => void): () => void;
}

export interface CommandCaptureParts {
  audioSource: AudioSource;
  wakeWord: LocalWakeWord;
  speechToText: SpeechToText;
  /** Usually the event bus's publish. */
  publish: (event: UserSaid) => void;
  /**
   * While Varys speaks on a device, and shortly after, wakes from that device are ignored. Echo
   * cancellation on the capture side does the real work; this is a safety net.
   */
  speaking?: SpeakingSignal;
  onError?: (error: unknown, deviceId: string) => void;
  /** Called when a wake is accepted and Varys starts listening for the command. */
  onListening?: (deviceId: string) => void;
  now?: () => number;
}

export interface CommandCapture {
  /** Starts listening to a device's microphone for the wake word and commands. */
  listen(deviceId: string): Unsubscribe;
  close(): void;
}

/** Wires a device's microphone to the wake word, then turns each spoken command into `user_said`. */
export async function createCommandCapture(
  config: VoiceConfig,
  parts: CommandCaptureParts,
): Promise<CommandCapture> {
  const settings = config.settings.commandCapture;
  const createDetector = await loadSpeechDetectors(config.modelsDir, settings);
  return createCommandCaptureWith({ ...parts, settings, createDetector });
}

interface Capture {
  wake: WakeDetection;
  detector: SpeechDetector;
  /** Detector position of the moment the wake word fired. */
  wakePosition: number;
  heardSamples: number;
  /** Audio that arrives while a segment is being transcribed. */
  held: Int16Array[] | undefined;
  /** A new wake heard during transcription, started once this command is done. */
  nextWake: { wake: WakeDetection; preRoll: Int16Array; heldFrom: number } | undefined;
}

interface Device {
  unsubscribe: Unsubscribe;
  preRoll: PreRoll;
  capture: Capture | undefined;
}

export function createCommandCaptureWith(
  options: CommandCaptureParts & {
    settings: CommandCaptureSettings;
    createDetector: () => SpeechDetector;
  },
): CommandCapture {
  const { settings, wakeWord, speechToText } = options;
  const onError =
    options.onError ??
    ((error: unknown, deviceId: string) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Could not capture a command from ${deviceId}: ${message}`);
    });
  const listenTimeout = (settings.listenTimeoutMs / 1000) * sampleRate;
  const maxCommand = (settings.maxCommandMs / 1000) * sampleRate;
  const devices = new Map<string, Device>();
  const now = options.now ?? Date.now;
  const quietUntil = new Map<string, number>();
  const stopTrackingSpeech = options.speaking?.onSpeaking((deviceId, speaking) => {
    if (!speaking) quietUntil.set(deviceId, now() + playbackTailMs);
  });

  const isPlaying = (deviceId: string) =>
    options.speaking?.isSpeaking(deviceId) === true || now() < (quietUntil.get(deviceId) ?? 0);

  const stopWaking = wakeWord.onWake((wake) => {
    const device = devices.get(wake.deviceId);
    if (device === undefined || isPlaying(wake.deviceId)) return;
    const current = device.capture;
    if (current === undefined) {
      startCapture(wake.deviceId, device, wake, device.preRoll.contents());
    } else if (current.held !== undefined && current.nextWake === undefined) {
      current.nextWake = {
        wake,
        preRoll: device.preRoll.contents(),
        heldFrom: current.held.length,
      };
    }
  });

  const startCapture = (
    deviceId: string,
    device: Device,
    wake: WakeDetection,
    preRoll: Int16Array,
  ): Capture => {
    options.onListening?.(deviceId);
    const capture: Capture = {
      wake,
      detector: options.createDetector(),
      wakePosition: preRoll.length,
      heardSamples: 0,
      held: undefined,
      nextWake: undefined,
    };
    device.capture = capture;
    handleSegments(deviceId, device, capture, capture.detector.accept(pcm16ToFloat(preRoll)));
    return capture;
  };

  /** Ends a capture, then starts the one for a wake heard while it was being transcribed. */
  const finish = (device: Device, capture: Capture) => {
    if (device.capture !== capture) return;
    device.capture = undefined;
    const next = capture.nextWake;
    if (next === undefined || devices.get(next.wake.deviceId) !== device) return;
    const held = (capture.held ?? []).slice(next.heldFrom);
    const started = startCapture(next.wake.deviceId, device, next.wake, next.preRoll);
    replay(next.wake.deviceId, device, started, held);
  };

  /**
   * A segment that ended before the wake word fired holds only the wake phrase (and anything
   * said before it), as when the user says "Hey Varys" and pauses. The command comes later.
   */
  const handleSegments = (
    deviceId: string,
    device: Device,
    capture: Capture,
    segments: SpeechSegment[],
  ): boolean => {
    const command = segments.filter(
      (segment) => segment.start + segment.samples.length > capture.wakePosition,
    );
    if (command.length === 0) return false;
    transcribe(deviceId, device, capture, command);
    return true;
  };

  const feed = (deviceId: string, device: Device, capture: Capture, audio: Pcm16Mono16k) => {
    capture.heardSamples += audio.length;
    if (handleSegments(deviceId, device, capture, capture.detector.accept(pcm16ToFloat(audio)))) {
      return;
    }
    if (capture.heardSamples >= maxCommand) {
      if (!handleSegments(deviceId, device, capture, capture.detector.flush())) {
        finish(device, capture);
      }
    } else if (capture.heardSamples >= listenTimeout && !capture.detector.speaking) {
      finish(device, capture);
    }
  };

  const transcribe = (
    deviceId: string,
    device: Device,
    capture: Capture,
    segments: SpeechSegment[],
  ) => {
    capture.held = [];
    speechToText.transcribe(floatToPcm16(concat(segments.map((segment) => segment.samples)))).then(
      (text) => {
        if (device.capture !== capture) return;
        const command = withoutWakePhrase(text);
        if (command !== "") {
          options.publish({
            type: "user_said",
            deviceId,
            at: capture.wake.at,
            transcript: command.slice(0, maxTranscriptChars),
          });
          finish(device, capture);
          return;
        }
        // Only the wake phrase so far ("Hey Varys" ... pause): keep listening for the command.
        const held = capture.held ?? [];
        capture.held = undefined;
        capture.nextWake = undefined;
        replay(deviceId, device, capture, held);
      },
      (error: unknown) => {
        finish(device, capture);
        onError(error, deviceId);
      },
    );
  };

  const replay = (deviceId: string, device: Device, capture: Capture, held: Int16Array[]) => {
    for (const [index, audio] of held.entries()) {
      if (device.capture !== capture) return;
      if (capture.held !== undefined) {
        capture.held.push(...held.slice(index));
        return;
      }
      feed(deviceId, device, capture, audio);
    }
  };

  const onAudio = (deviceId: string, audio: Pcm16Mono16k) => {
    const device = devices.get(deviceId);
    if (device === undefined || audio.length === 0) return;
    device.preRoll.push(audio);
    const capture = device.capture;
    if (capture !== undefined) {
      if (capture.held !== undefined) capture.held.push(audio);
      else feed(deviceId, device, capture, audio);
    }
    wakeWord.accept(deviceId, audio);
  };

  const stopDevice = (deviceId: string) => {
    const device = devices.get(deviceId);
    if (device === undefined) return;
    devices.delete(deviceId);
    device.unsubscribe();
    wakeWord.forget(deviceId);
  };

  return {
    listen(deviceId) {
      if (!devices.has(deviceId)) {
        const device: Device = {
          unsubscribe: () => {},
          preRoll: createPreRoll((preRollMs / 1000) * sampleRate),
          capture: undefined,
        };
        devices.set(deviceId, device);
        device.unsubscribe = options.audioSource.onAudio(deviceId, (audio) =>
          onAudio(deviceId, audio),
        );
      }
      return () => stopDevice(deviceId);
    },
    close() {
      stopWaking();
      stopTrackingSpeech?.();
      for (const deviceId of [...devices.keys()]) stopDevice(deviceId);
    },
  };
}

const greeting = "(?:hey|hi|hello|okay|ok|hay|pay)";
const knownSpellings = "(?:varys|varis|veries|verys|vares)";
/** Either a known spelling of the name, or a greeting followed by any word starting with V. */
const wakePhrase = new RegExp(
  String.raw`^(?:[^.!?]{0,40}[.!?,]\s*)?(?:(?:${greeting}[\s,.!?-]+)?${knownSpellings}|${greeting}[\s,.!?-]+v[a-z']{2,8})(?![a-z])[\s,.!?-]*`,
  "i",
);
const onlyGreeting = new RegExp(String.raw`^[\s,.!?-]*(?:${greeting}[\s,.!?-]*)?$`, "i");

/** True when a transcript starts with the wake phrase. */
export function startsWithWakePhrase(transcript: string): boolean {
  return wakePhrase.test(transcript);
}

/**
 * Removes the wake phrase (and anything said just before it) from the start of a transcript.
 * Speech-to-text spells the name in several ways, so common spellings are accepted.
 */
export function withoutWakePhrase(transcript: string): string {
  const rest = transcript.replace(wakePhrase, "").trim();
  return onlyGreeting.test(rest) ? "" : rest;
}

interface PreRoll {
  push(audio: Int16Array): void;
  contents(): Int16Array;
}

function createPreRoll(capacity: number): PreRoll {
  const buffer = new Int16Array(capacity);
  let length = 0;
  return {
    push(audio) {
      if (audio.length >= capacity) {
        buffer.set(audio.subarray(audio.length - capacity));
        length = capacity;
        return;
      }
      const keep = Math.min(length, capacity - audio.length);
      buffer.copyWithin(0, length - keep, length);
      buffer.set(audio, keep);
      length = keep + audio.length;
    },
    contents() {
      return buffer.slice(0, length);
    },
  };
}

function concat(parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
