import type { AudioChunk } from "../core/providers.js";
import { MIC_SAMPLE_RATE } from "./binary.js";
import {
  createDownsampler,
  createResampler,
  floatToPcm16,
  pcm16ToFloat,
  pcm16ToMono,
} from "./pcm.js";

/** Calls carry 48 kHz mono audio in 20 ms frames, as Opus does. */
export const CALL_SAMPLE_RATE = 48_000;
export const FRAME_SAMPLES = CALL_SAMPLE_RATE / 50;

/**
 * A stream starts playing once this much is queued, so a provider that is slower than real
 * time for a moment doesn't stutter. A short reply that never fills it plays as soon as the
 * provider says nothing more is coming for now, or after waiting as long.
 */
const PREBUFFER_SAMPLES = CALL_SAMPLE_RATE / 2;
const PREBUFFER_MS = 500;
/** Audio read from a provider ahead of what has played; ending a stream cuts it this soon. */
const READ_AHEAD_SAMPLES = CALL_SAMPLE_RATE;
/** Running dry for less than this mid-stream is a gap the user hears, not a pause. */
const GAP_MS = 1000;
/** How loud Varys stays while the user talks over it: low enough to be heard over. */
export const DUCKED_GAIN = 0.3;
/** Varys gets quieter this fast, so the user hears it react as they start to speak... */
const DUCK_RAMP_MS = 80;
/** ...and comes back this gently, so it doesn't jump. */
const RESTORE_RAMP_MS = 300;
/** Microphone audio is handed on in 100 ms pieces. */
const MIC_PIECE_SAMPLES = MIC_SAMPLE_RATE / 10;

/** What the hub gives a call: audio to send, and somewhere to put what the device heard. */
export interface CallAudio {
  /** The next 20 ms to play on the device; silence when Varys has nothing to say. */
  nextFrame(): Int16Array;
  /** Audio the device's microphone heard, 48 kHz mono. */
  heard(samples: Int16Array): void;
}

/** One device's audio connection, e.g. WebRTC to its browser. */
/** A microphone or speaker of the computer itself, such as Bluetooth headphones. */
export interface LocalAudioDevice {
  /** How the computer tells it apart, across restarts. */
  uid: string;
  /** Its name, e.g. "AirPods" or "MacBook Air Speakers". */
  name: string;
  input: boolean;
  output: boolean;
}

/** Which of the computer's own devices its audio uses; unset follows the computer's default. */
export interface LocalAudioRoute {
  microphone?: string | undefined;
  speaker?: string | undefined;
}

/** The computer's own microphones and speakers, and a way to use one of them. */
export interface LocalAudioRoutes {
  devices(): LocalAudioDevice[];
  /** Called when devices come or go. */
  onDevices(listener: () => void): () => void;
  /** Uses these devices from now on, by uid; starting again only if that changes anything. */
  use(route: LocalAudioRoute): void;
}

export interface AudioPeer {
  /** Starts exchanging audio. The peer takes one frame every 20 ms, in real time. */
  start(audio: CallAudio): void;
  /** Called once when the connection is gone for good. */
  onClose(handler: () => void): void;
  close(): void;
  /**
   * False when the device's microphone hears its own speaker, as a plain microphone next to a
   * loudspeaker does: Varys then doesn't listen there while it talks. Unset means it cancels
   * echo, as browsers and the Mac do.
   */
  readonly echoCancelling?: boolean;
  /**
   * Turns down what else the device plays, such as music, while the user may be talking to
   * Varys, or back up. A device that can't leaves this out.
   */
  quieter?(on: boolean): Promise<void>;
  /** The computer's own microphones and speakers it can switch between, if it can. */
  readonly routes?: LocalAudioRoutes;
}

export interface MixerStream {
  push(chunk: AudioChunk): void;
  /** Nothing more follows; `played` resolves once the rest has played. */
  end(): void;
  /**
   * Nothing more is coming for now, e.g. a whole short sentence is in: what is queued plays
   * at once instead of waiting to fill the prebuffer.
   */
  flush(): void;
  /** Resolves when the stream can take more audio without reading too far ahead. */
  room(): Promise<void>;
  readonly played: Promise<void>;
  /** Times the stream ran dry partway through and the user heard a break. */
  readonly gaps: number;
  /** Drops the stream, played or not; `played` fails if it hadn't played yet. */
  close(): void;
}

export interface Mixer {
  open(): MixerStream;
  nextFrame(): Int16Array;
  /** Whether any stream has audio playing or about to play. */
  speaking(): boolean;
  /** Ends every open stream with `error`. */
  fail(error: Error): void;
  /**
   * The user is talking over Varys: what plays gets quieter until `ducked` is false again, as
   * a person stops to listen. A device that has finished talking plays its next words at full
   * volume.
   */
  duck(ducked: boolean): void;
}

interface Stream {
  queue: Float32Array[];
  /** Read position in `queue[0]`. */
  offset: number;
  queued: number;
  started: boolean;
  ended: boolean;
  /** The provider has nothing more for now, so what is queued needn't fill the prebuffer. */
  flushed: boolean;
  finishing: boolean;
  starvedAt: number | undefined;
  /** When the audio waiting for the stream to start began to arrive. */
  waitingSince: number | undefined;
  lastAudioAt: number | undefined;
  gaps: number;
  resample: { rate: number; convert: (input: Float32Array) => Float32Array<ArrayBuffer> };
  waiters: Array<() => void>;
  resolve(): void;
  reject(error: Error): void;
}

/**
 * Mixes every stream playing on one device into a single run of 20 ms frames, in real time:
 * the call takes a frame every 20 ms, and the browser's jitter buffer smooths the network.
 * Each stream is converted to 48 kHz as one continuous wave.
 */
export function createMixer(options: {
  now: () => number;
  /** How long the device takes to play a frame after the call sent it. */
  playoutMs: number;
}): Mixer {
  const { now, playoutMs } = options;
  const streams = new Set<Stream>();
  let gain = 1;
  let ducked = false;
  /** When any audio was last mixed in. */
  let mixedAt: number | undefined;
  const sampleStep = (ms: number) => (1 - DUCKED_GAIN) / ((ms / 1000) * CALL_SAMPLE_RATE);

  /** Turns the mix down or up towards where it should be, a little each sample. */
  const applyGain = (mix: Float32Array) => {
    const target = ducked ? DUCKED_GAIN : 1;
    if (gain === 1 && target === 1) return;
    const step = sampleStep(ducked ? DUCK_RAMP_MS : RESTORE_RAMP_MS);
    for (let i = 0; i < mix.length; i++) {
      if (gain > target) gain = Math.max(target, gain - step);
      else if (gain < target) gain = Math.min(target, gain + step);
      mix[i] = (mix[i] ?? 0) * gain;
    }
  };

  const wake = (stream: Stream) => {
    for (const waiter of stream.waiters.splice(0)) waiter();
  };

  const take = (stream: Stream, into: Float32Array): number => {
    let filled = 0;
    while (filled < into.length) {
      const head = stream.queue[0];
      if (head === undefined) break;
      const count = Math.min(into.length - filled, head.length - stream.offset);
      for (let i = 0; i < count; i++) {
        into[filled + i] = (into[filled + i] ?? 0) + (head[stream.offset + i] ?? 0);
      }
      filled += count;
      stream.offset += count;
      if (stream.offset >= head.length) {
        stream.queue.shift();
        stream.offset = 0;
      }
    }
    stream.queued -= filled;
    return filled;
  };

  const finish = (stream: Stream) => {
    stream.finishing = true;
    setTimeout(() => {
      streams.delete(stream);
      stream.resolve();
    }, playoutMs);
  };

  return {
    open() {
      let resolve = () => {};
      let reject: (error: Error) => void = () => {};
      const played = new Promise<void>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      // Callers await `played` after the last chunk; until then a failure shows in `room`.
      played.catch(() => {});
      let failure: Error | undefined;
      const stream: Stream = {
        queue: [],
        offset: 0,
        queued: 0,
        started: false,
        ended: false,
        flushed: false,
        finishing: false,
        starvedAt: undefined,
        waitingSince: undefined,
        lastAudioAt: undefined,
        gaps: 0,
        resample: { rate: 0, convert: (input) => Float32Array.from(input) },
        waiters: [],
        resolve,
        reject: (error) => {
          failure ??= error;
          streams.delete(stream);
          wake(stream);
          reject(error);
        },
      };
      streams.add(stream);
      return {
        push(chunk) {
          if (failure !== undefined) throw failure;
          if (stream.resample.rate !== chunk.sampleRate) {
            stream.resample = {
              rate: chunk.sampleRate,
              convert: createResampler(chunk.sampleRate, CALL_SAMPLE_RATE),
            };
          }
          const samples = stream.resample.convert(pcm16ToMono(chunk.samples, chunk.channels));
          if (samples.length === 0) return;
          if (!stream.started && stream.queued === 0) stream.waitingSince = now();
          stream.flushed = false;
          stream.queue.push(samples);
          stream.queued += samples.length;
        },
        end() {
          if (failure !== undefined) throw failure;
          stream.ended = true;
          if (stream.queued === 0 && !stream.finishing) {
            // Nothing left to play; if nothing was ever heard, there is nothing to wait for.
            if (stream.lastAudioAt === undefined) {
              streams.delete(stream);
              stream.resolve();
            } else {
              finish(stream);
            }
          }
        },
        flush() {
          if (stream.queued > 0) stream.flushed = true;
        },
        room() {
          if (failure !== undefined) return Promise.reject(failure);
          if (stream.queued < READ_AHEAD_SAMPLES) return Promise.resolve();
          return new Promise<void>((done) => stream.waiters.push(done)).then(() => {
            if (failure !== undefined) throw failure;
          });
        },
        played,
        get gaps() {
          return stream.gaps;
        },
        close() {
          stream.reject(new Error("The stream was stopped"));
        },
      };
    },
    nextFrame() {
      const mix = new Float32Array(FRAME_SAMPLES);
      const at = now();
      for (const stream of streams) {
        if (stream.finishing) continue;
        if (!stream.started) {
          const waited =
            stream.queued > 0 &&
            stream.waitingSince !== undefined &&
            at - stream.waitingSince >= PREBUFFER_MS;
          const full = stream.queued >= PREBUFFER_SAMPLES || stream.ended || stream.flushed;
          if (!full && !waited) continue;
          stream.started = true;
          stream.flushed = false;
          stream.waitingSince = undefined;
          if (stream.starvedAt !== undefined && at - stream.starvedAt < GAP_MS) stream.gaps += 1;
          stream.starvedAt = undefined;
        }
        const filled = take(stream, mix);
        if (filled > 0) {
          stream.lastAudioAt = at;
          mixedAt = at;
        }
        if (stream.queued < READ_AHEAD_SAMPLES) wake(stream);
        if (stream.queued > 0) continue;
        if (stream.ended) {
          finish(stream);
        } else if (filled < FRAME_SAMPLES) {
          stream.started = false;
          stream.starvedAt = at;
        }
      }
      // Done talking for a while: whatever Varys says next starts at full volume.
      if (mixedAt === undefined || at - mixedAt >= GAP_MS) {
        ducked = false;
        gain = 1;
      }
      applyGain(mix);
      return floatToPcm16(mix);
    },
    duck(on) {
      ducked = on;
    },
    speaking() {
      const at = now();
      for (const stream of streams) {
        if (stream.finishing || (stream.started && stream.queued > 0)) return true;
        if (stream.lastAudioAt !== undefined && at - stream.lastAudioAt < playoutMs) return true;
      }
      return false;
    },
    fail(error) {
      for (const stream of [...streams]) stream.reject(error);
    },
  };
}

/** Turns a call's 48 kHz microphone audio into 16 kHz PCM16 in 100 ms pieces. */
export function createMicrophoneInput(deliver: (samples: Int16Array) => void) {
  const downsample = createDownsampler(CALL_SAMPLE_RATE, MIC_SAMPLE_RATE);
  let pending: Int16Array[] = [];
  let pendingLength = 0;
  return (samples: Int16Array) => {
    const piece = downsample(pcm16ToFloat(samples, 1)[0] ?? new Float32Array(0));
    pending.push(piece);
    pendingLength += piece.length;
    if (pendingLength < MIC_PIECE_SAMPLES) return;
    const joined = new Int16Array(pendingLength);
    let offset = 0;
    for (const part of pending) {
      joined.set(part, offset);
      offset += part.length;
    }
    pending = [];
    pendingLength = 0;
    deliver(joined);
  };
}
