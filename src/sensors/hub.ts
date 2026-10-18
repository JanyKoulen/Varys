import type {
  AudioChunk,
  AudioSink,
  AudioSource,
  AudioStream,
  FrameSource,
  JpegBytes,
} from "../core/index.js";
import { encodePlayback, MAX_PLAYBACK_SAMPLES } from "./binary.js";
import type { SensorServerMessage } from "./protocol.js";

/** Frames older than this are not handed out; the camera has probably stalled. */
export const FRAME_MAX_AGE_MS = 10_000;
/** Frames arriving faster than this are dropped. */
const MIN_FRAME_INTERVAL_MS = 100;
const PLAYED_GRACE_MS = 10_000;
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
  /** Called when a sensor attaches, detaches or changes what it captures. */
  onChange(listener: () => void): () => void;
}

interface Session {
  connection: SensorConnection;
  status: SensorStatus;
  frame?: { jpeg: JpegBytes; at: number };
  pending: Map<number, { resolve(): void; reject(error: Error): void }>;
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
    async play(deviceId: string, audio: AudioStream) {
      const session = sessions.get(deviceId);
      if (session === undefined) throw new Error(`Device ${deviceId} is not connected`);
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
      setSpeaking(deviceId, 1);
      try {
        for await (const chunk of audio) {
          if (detached !== undefined) throw detached;
          for (const piece of splitChunk(chunk)) {
            session.connection.sendBinary(encodePlayback({ streamId, ...piece }));
            durationMs += (piece.samples.length / piece.channels / piece.sampleRate) * 1000;
          }
          await waitForDrain(deviceId, session);
        }
        if (detached !== undefined) throw detached;
        session.connection.sendJson({ type: "play-end", streamId });
        // A page in a background tab may never report back; don't wait forever.
        timer = setTimeout(resolvePlayed, durationMs + PLAYED_GRACE_MS);
        await played;
      } finally {
        clearTimeout(timer);
        session.pending.delete(streamId);
        setSpeaking(deviceId, -1);
      }
    },
  };

  return {
    frameSource,
    audioSink,
    speaking: {
      isSpeaking: (deviceId) => activePlayback.has(deviceId),
      onSpeaking(handler) {
        speakingHandlers.add(handler);
        return () => speakingHandlers.delete(handler);
      },
    },
    attach(deviceId, connection) {
      const session: Session = {
        connection,
        status: { camera: false, microphone: false },
        pending: new Map(),
      };
      sessions.set(deviceId, session);
      changed();
      const current = () => sessions.get(deviceId) === session;
      return {
        frame(jpeg) {
          if (!current()) return;
          const at = now();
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
    onChange(listener) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
  };
}
