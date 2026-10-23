import type {
  AudioChunk,
  AudioSink,
  AudioSource,
  AudioStream,
  FrameSource,
  JpegBytes,
} from "../core/index.js";
import { encodePlayback, MAX_PLAYBACK_SAMPLES } from "./binary.js";
import { jpegSize } from "./jpeg-size.js";
import type { SensorServerMessage } from "./protocol.js";

/** Frames older than this are not handed out; the camera has probably stalled. */
export const FRAME_MAX_AGE_MS = 10_000;
/** Frames arriving faster than this are dropped. */
const MIN_FRAME_INTERVAL_MS = 100;
const PLAYED_GRACE_MS = 10_000;
/**
 * Speech providers stream audio in pieces of a few milliseconds. Each piece the page plays is a
 * separate buffer, and a late or tiny one leaves an audible click, so pieces are merged first.
 */
const MIN_PLAYBACK_MS = 150;
const HIGH_WATER_BYTES = 1_000_000;

export interface SensorConnection {
  sendJson(message: SensorServerMessage): void;
  sendBinary(bytes: Uint8Array): void;
  /** Bytes queued but not yet sent. */
  bufferedAmount(): number;
}

export interface SensorStatus {
  camera: boolean;
  microphone: boolean;
}

export interface AttachedSensor {
  frame(jpeg: Uint8Array): void;
  audio(samples: Int16Array): void;
  status(status: SensorStatus): void;
  played(streamId: number): void;
  detach(): void;
}

/**
 * Whether Varys's own speech is playing on a device, from the first chunk until the page
 * reports it has finished. The browser's echo canceller does the real work; this lets
 * listeners such as the wake word ignore the microphone while Varys talks.
 */
export interface SpeakingSignal {
  isSpeaking(deviceId: string): boolean;
  onSpeaking(handler: (deviceId: string, speaking: boolean) => void): () => void;
}

export interface SensorHub {
  attach(deviceId: string, connection: SensorConnection): AttachedSensor;
  readonly frameSource: FrameSource;
  readonly audioSink: AudioSink;
  /** Subscriptions are per device and keep delivering across reconnects. */
  readonly audioSource: AudioSource;
  readonly speaking: SpeakingSignal;
  status(deviceId: string): SensorStatus | undefined;
  frameStats(deviceId: string): FrameStats | undefined;
  /** Called when a sensor attaches, detaches or changes what it captures. */
  onChange(listener: () => void): () => void;
}

/** What a camera has been sending over the last few seconds; for diagnostics. */
export interface FrameStats {
  framesPerSecond: number;
  /** Frames identical to the one before, as from a paused or frozen video. */
  repeatedPerSecond: number;
  width?: number;
  height?: number;
}

const STATS_WINDOW_MS = 5000;

interface Session {
  connection: SensorConnection;
  status: SensorStatus;
  frame?: { jpeg: JpegBytes; at: number };
  received: Array<{ at: number; repeated: boolean }>;
  lastReceived?: Uint8Array;
  size?: { width: number; height: number };
  pending: Map<number, { resolve(): void; reject(error: Error): void }>;
}

function sameBytes(left: Uint8Array | undefined, right: Uint8Array): boolean {
  if (left === undefined || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}

/** Merges consecutive chunks until each holds at least `minMs` of audio, or the format changes. */
export async function* coalesceChunks(
  audio: AudioStream,
  minMs: number,
): AsyncGenerator<AudioChunk> {
  let pending: AudioChunk[] = [];
  let pendingSamples = 0;
  const flush = (): AudioChunk | undefined => {
    const [first] = pending;
    if (first === undefined) return undefined;
    const samples = new Int16Array(pendingSamples);
    let offset = 0;
    for (const chunk of pending) {
      samples.set(chunk.samples, offset);
      offset += chunk.samples.length;
    }
    pending = [];
    pendingSamples = 0;
    return { sampleRate: first.sampleRate, channels: first.channels, samples };
  };
  for await (const chunk of audio) {
    const first = pending[0];
    if (
      first !== undefined &&
      (first.sampleRate !== chunk.sampleRate || first.channels !== chunk.channels)
    ) {
      const merged = flush();
      if (merged !== undefined) yield merged;
    }
    pending.push(chunk);
    pendingSamples += chunk.samples.length;
    const ms = (pendingSamples / chunk.channels / chunk.sampleRate) * 1000;
    if (ms >= minMs) {
      const merged = flush();
      if (merged !== undefined) yield merged;
    }
  }
  const rest = flush();
  if (rest !== undefined) yield rest;
}

function* splitChunk(chunk: AudioChunk): Generator<AudioChunk> {
  const step = Math.floor(MAX_PLAYBACK_SAMPLES / chunk.channels) * chunk.channels;
  for (let start = 0; start < chunk.samples.length; start += step) {
    yield { ...chunk, samples: chunk.samples.subarray(start, start + step) };
  }
}

export function createSensorHub(now: () => number = Date.now): SensorHub {
  const sessions = new Map<string, Session>();
  const audioHandlers = new Map<string, Set<(samples: Int16Array) => void>>();
  const changeListeners = new Set<() => void>();
  const speakingHandlers = new Set<(deviceId: string, speaking: boolean) => void>();
  const activePlayback = new Map<string, number>();
  /**
   * Open streams per device. A live conversation keeps its stream open between replies, so a
   * device counts as speaking only while a stream has audio left to play.
   */
  const playheads = new Map<string, Set<{ until: number; sentAll: boolean }>>();
  let nextStreamId = 1;

  const setSpeaking = (deviceId: string, delta: 1 | -1) => {
    const before = activePlayback.get(deviceId) ?? 0;
    const after = before + delta;
    if (after === 0) activePlayback.delete(deviceId);
    else activePlayback.set(deviceId, after);
    if ((before === 0) !== (after === 0)) {
      for (const handler of speakingHandlers) handler(deviceId, after > 0);
    }
  };

  const changed = () => {
    for (const listener of changeListeners) listener();
  };

  const waitForDrain = async (deviceId: string, session: Session) => {
    while (
      sessions.get(deviceId) === session &&
      session.connection.bufferedAmount() > HIGH_WATER_BYTES
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  const frameSource: FrameSource = {
    async latestFrame(deviceId) {
      const session = sessions.get(deviceId);
      if (session === undefined) throw new Error(`Device ${deviceId} is not connected`);
      if (session.frame === undefined)
        throw new Error(`Device ${deviceId} has not sent a frame yet`);
      if (now() - session.frame.at > FRAME_MAX_AGE_MS) {
        throw new Error(`Device ${deviceId} has not sent a frame recently`);
      }
      return session.frame.jpeg;
    },
  };

  const audioSink: AudioSink = {
    async play(deviceId: string, audio: AudioStream, signal?: AbortSignal) {
      const session = sessions.get(deviceId);
      if (session === undefined) throw new Error(`Device ${deviceId} is not connected`);
      const stopped = () => signal?.aborted === true;
      if (stopped()) return;
      const streamId = nextStreamId;
      nextStreamId = nextStreamId >= 0xffffffff ? 1 : nextStreamId + 1;
      let durationMs = 0;

      let detached: Error | undefined;
      let resolvePlayed = () => {};
      const played = new Promise<void>((resolve, reject) => {
        resolvePlayed = resolve;
        session.pending.set(streamId, {
          resolve,
          reject: (error) => {
            detached = error;
            reject(error);
          },
        });
      });
      // `played` is awaited below; until then a disconnect is checked through `detached`.
      played.catch(() => {});

      let timer: ReturnType<typeof setTimeout> | undefined;
      const playhead = { until: 0, sentAll: false };
      const streams = playheads.get(deviceId) ?? new Set();
      playheads.set(deviceId, streams.add(playhead));
      // Stopped: the page drops what it has queued, and nothing more is sent or waited for.
      const stop = () => {
        session.connection.sendJson({ type: "play-stop", streamId });
        resolvePlayed();
      };
      signal?.addEventListener("abort", stop, { once: true });
      setSpeaking(deviceId, 1);
      try {
        for await (const chunk of coalesceChunks(audio, MIN_PLAYBACK_MS)) {
          if (stopped()) return;
          if (detached !== undefined) throw detached;
          for (const piece of splitChunk(chunk)) {
            session.connection.sendBinary(encodePlayback({ streamId, ...piece }));
            const pieceMs = (piece.samples.length / piece.channels / piece.sampleRate) * 1000;
            durationMs += pieceMs;
            playhead.until = Math.max(playhead.until, now()) + pieceMs;
          }
          await waitForDrain(deviceId, session);
        }
        if (stopped()) return;
        if (detached !== undefined) throw detached;
        playhead.sentAll = true;
        session.connection.sendJson({ type: "play-end", streamId });
        // A page in a background tab may never report back; don't wait forever.
        timer = setTimeout(resolvePlayed, durationMs + PLAYED_GRACE_MS);
        await played;
      } finally {
        signal?.removeEventListener("abort", stop);
        clearTimeout(timer);
        session.pending.delete(streamId);
        streams.delete(playhead);
        if (streams.size === 0) playheads.delete(deviceId);
        setSpeaking(deviceId, -1);
      }
    },
  };

  return {
    frameSource,
    audioSink,
    speaking: {
      isSpeaking: (deviceId) =>
        [...(playheads.get(deviceId) ?? [])].some(
          (stream) => stream.sentAll || stream.until > now(),
        ),
      onSpeaking(handler) {
        speakingHandlers.add(handler);
        return () => speakingHandlers.delete(handler);
      },
    },
    attach(deviceId, connection) {
      const session: Session = {
        connection,
        status: { camera: false, microphone: false },
        received: [],
        pending: new Map(),
      };
      sessions.set(deviceId, session);
      changed();
      const current = () => sessions.get(deviceId) === session;
      return {
        frame(jpeg) {
          if (!current()) return;
          const at = now();
          session.received.push({ at, repeated: sameBytes(session.lastReceived, jpeg) });
          while ((session.received[0]?.at ?? at) < at - STATS_WINDOW_MS) session.received.shift();
          session.lastReceived = jpeg;
          session.size = jpegSize(jpeg) ?? session.size;
          if (session.frame !== undefined && at - session.frame.at < MIN_FRAME_INTERVAL_MS) return;
          session.frame = { jpeg, at };
        },
        audio(samples) {
          if (!current()) return;
          for (const handler of audioHandlers.get(deviceId) ?? []) handler(samples);
        },
        status(status) {
          if (!current()) return;
          session.status = status;
          if (!status.camera) delete session.frame;
          changed();
        },
        played(streamId) {
          session.pending.get(streamId)?.resolve();
          session.pending.delete(streamId);
        },
        detach() {
          for (const { reject } of session.pending.values()) {
            reject(new Error(`Device ${deviceId} disconnected during playback`));
          }
          session.pending.clear();
          if (!current()) return;
          sessions.delete(deviceId);
          changed();
        },
      };
    },
    audioSource: {
      onAudio(deviceId, handler) {
        const handlers = audioHandlers.get(deviceId) ?? new Set();
        handlers.add(handler);
        audioHandlers.set(deviceId, handlers);
        return () => {
          handlers.delete(handler);
          if (handlers.size === 0) audioHandlers.delete(deviceId);
        };
      },
    },
    status: (deviceId) => sessions.get(deviceId)?.status,
    frameStats(deviceId) {
      const session = sessions.get(deviceId);
      if (session === undefined) return undefined;
      const since = now() - STATS_WINDOW_MS;
      const recent = session.received.filter((entry) => entry.at >= since);
      const perSecond = (count: number) => Math.round((count / (STATS_WINDOW_MS / 1000)) * 10) / 10;
      return {
        framesPerSecond: perSecond(recent.length),
        repeatedPerSecond: perSecond(recent.filter((entry) => entry.repeated).length),
        ...session.size,
      };
    },
    onChange(listener) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
  };
}
