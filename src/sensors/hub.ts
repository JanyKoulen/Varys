import type {
  AudioChunk,
  AudioSink,
  AudioSource,
  AudioStream,
  FrameSource,
  JpegBytes,
  Photo,
} from "../core/providers.js";
import {
  type AudioPeer,
  createMicrophoneInput,
  createMixer,
  FRAME_SAMPLES,
  type Mixer,
  type MixerStream,
} from "./call-audio.js";
import { jpegSize } from "./jpeg-size.js";
import type { SensorServerMessage } from "./protocol.js";

// Where every connected device meets the rest of Varys. This computer's own audio, a paired phone
// or board, a Cast speaker or a device config.json adds attaches here, and the hub turns them into
// the plain seams of core/providers.ts: one `FrameSource` for every camera, one `AudioSource` for
// every microphone and one `AudioSink` for every speaker, by device id. It also knows whether Varys
// is speaking on a device, so listeners can ignore the microphone meanwhile, and keeps speech and
// photo requests waiting while a device sets up its call.

/** Frames older than this are not handed out; the camera has probably stalled. */
export const FRAME_MAX_AGE_MS = 10_000;
/** Frames arriving faster than this are dropped. */
const MIN_FRAME_INTERVAL_MS = 100;
/**
 * Events a device may send in a burst, and how fast it earns another: a doorbell pressed again
 * and again is a few, while a broken device sending thousands doesn't fill the routines' queue.
 */
const EVENT_BURST = 10;
const EVENT_EVERY_MS = 1000;
/**
 * A device saying it is in use is heard at most this often, whatever it sends: a sign every few
 * minutes keeps the user there, so more would only cost work.
 */
const IN_USE_EVERY_MS = 2000;
/** A frame sent this long before an event, or less, is its picture. */
const EVENT_PICTURE_MS = 3000;
/** How long a device takes to play what the call sent: its jitter buffer and speaker. */
export const PLAYOUT_MS = 200;
/** A provider that gives no audio for this long has nothing more for now. */
const IDLE_MS = 30;
/** A device that just connected gets this long to set up its call before speech fails. */
export const CALL_WAIT_MS = 5000;
/**
 * How long a device gets to take a photo and send it: a phone's camera may need a moment to
 * switch to its full size, and a big picture a few seconds over Wi-Fi.
 */
export const PHOTO_WAIT_MS = 12_000;
/**
 * A device that hears its own speaker stays deaf this much longer after Varys's speech has
 * played: the last words still on their way out, and the room's echo.
 */
export const ECHO_TAIL_MS = 300;

export interface SensorConnection {
  sendJson(message: SensorServerMessage): void;
}

export interface SensorStatus {
  camera: boolean;
  microphone: boolean;
  /** False for a device that can't play anything; unset means it can. */
  speaker?: boolean;
  /** True when its camera takes a full-quality photo when asked; unset means it can't. */
  photos?: boolean;
  /** The events it may send, e.g. `doorbell_pressed`, so an agent knows what to run on. */
  events?: readonly string[];
}

/** Something that happened at a device, as the device named it: "doorbell_pressed". */
export interface DeviceEvent {
  name: string;
  /** A few words about it from the device. Untrusted. */
  data?: string;
}

/**
 * A speaker that plays whole lines rather than holding a live call, e.g. a speaker Varys casts
 * to over the network: it takes each line's audio and resolves once that has played there.
 */
export interface SpeechPlayer {
  /** Resolves when the line has played; once `signal` aborts, it stops there and resolves. */
  play(audio: AudioStream, signal?: AbortSignal): Promise<void>;
  /**
   * Turns down what the device plays for someone else, such as music, while the user may be
   * talking to Varys, or back up again. A device that can't leaves this out.
   */
  quieter?(on: boolean): Promise<void>;
}

export interface AttachedSensor {
  frame(jpeg: Uint8Array): void;
  /** The photo Varys asked for; `preview` is empty when the device sent none. */
  photo(photoId: number, jpeg: Uint8Array, preview: Uint8Array): void;
  /** The device couldn't take the photo Varys asked for. */
  photoFailed(photoId: number, reason?: string): void;
  status(status: SensorStatus): void;
  /** The device's audio call is up; it replaces an earlier one. */
  call(peer: AudioPeer): void;
  /** The device plays whole lines instead of holding a call, from now on. */
  player(player: SpeechPlayer): void;
  /**
   * Something happened at the device. A frame it sent just before is the picture of it, kept
   * as its newest even when frames came faster than they are kept.
   */
  event(event: DeviceEvent): void;
  /** The user is using the device right now. */
  inUse(): void;
  detach(): void;
}

/**
 * Whether Varys's own speech is playing on a device, until the last of it has had time to
 * play. A live conversation keeps its stream open between replies, so this is off while the
 * stream has nothing to say. The browser's echo canceller does the real work; this lets
 * listeners such as the wake word ignore the microphone while Varys talks.
 */
export interface SpeakingSignal {
  isSpeaking(deviceId: string): boolean;
  /** Plays Varys's speech on the device quieter while the user talks over it, or as before. */
  duck(deviceId: string, ducked: boolean): void;
  /**
   * Turns down what else the device plays, such as music on a Cast speaker, while the user may
   * be talking to Varys, or back up. Does nothing on a device that can't.
   */
  quieter(deviceId: string, on: boolean): void;
  onSpeaking(handler: (deviceId: string, speaking: boolean) => void): () => void;
}

export interface SensorHub {
  /**
   * A device that connected. Until it says what it has, `status` is taken: a device that has
   * only a camera says so at once, so it is never picked as a speaker in between.
   */
  attach(deviceId: string, connection: SensorConnection, status?: SensorStatus): AttachedSensor;
  readonly frameSource: FrameSource;
  readonly audioSink: AudioSink;
  /** Subscriptions are per device and keep delivering across reconnects. */
  readonly audioSource: AudioSource;
  readonly speaking: SpeakingSignal;
  status(deviceId: string): SensorStatus | undefined;
  /** Whether the device's audio call is up, so speech played there is heard. */
  calling(deviceId: string): boolean;
  /**
   * Whether the user touched the device since it connected and its audio call is still up: a
   * phone in their hand, with Varys's page open.
   */
  inHand(deviceId: string): boolean;
  /** Whether the device plays whole lines, as a speaker Varys casts to does, not a call. */
  playsLines(deviceId: string): boolean;
  frameStats(deviceId: string): FrameStats | undefined;
  /** Called when a sensor attaches, detaches or changes what it captures. */
  onChange(listener: () => void): () => void;
  /** Called with each event a device sends, unless it sends them too fast. */
  onEvent(listener: (deviceId: string, event: DeviceEvent) => void): () => void;
  /** Called when the user is using a device, at most every few seconds for each. */
  onInUse(listener: (deviceId: string) => void): () => void;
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
  mixer: Mixer;
  peer?: AudioPeer;
  /** Plays whole lines, for a speaker without a call. */
  player?: SpeechPlayer;
  /** Speech waiting for the call to come up. */
  callWaiters: Set<{ resolve(): void; reject(error: Error): void }>;
  /** Photos asked for and not yet sent, by photo id. */
  photos: Map<number, { resolve(photo: Photo): void; reject(error: Error): void }>;
  /** Events it may still send right away, and when it last earned one. */
  events: { left: number; at: number; dropped: boolean };
  /** The user touched it since it connected: it is in their hand. */
  touched?: boolean;
}

/** Compared natively: a camera's frames are large, and every one is compared with the last. */
function sameBytes(left: Uint8Array | undefined, right: Uint8Array): boolean {
  return left !== undefined && left.length === right.length && Buffer.compare(left, right) === 0;
}

/**
 * Reads a provider's speech into a stream as fast as it can take it, and resolves once the
 * last of it has played. A provider that has nothing more right away, e.g. after a whole short
 * sentence, lets what it gave play now rather than wait to fill the prebuffer.
 */
async function feed(stream: MixerStream, chunks: AsyncIterator<AudioChunk>): Promise<void> {
  for (;;) {
    const next = chunks.next();
    let idle: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<"idle">((resolve) => {
      idle = setTimeout(() => resolve("idle"), IDLE_MS);
    });
    const first = await Promise.race([next, waited]);
    clearTimeout(idle);
    if (first === "idle") stream.flush();
    const result = first === "idle" ? await next : first;
    if (result.done === true) break;
    stream.push(result.value);
    await stream.room();
  }
  stream.end();
  await stream.played;
}

export interface SensorHubOptions {
  now?: () => number;
  /** Things worth knowing about one device's audio, e.g. speech that arrived too slowly. */
  log?: (deviceId: string, line: string) => void;
}

export function createSensorHub(options: SensorHubOptions = {}): SensorHub {
  const now = options.now ?? Date.now;
  const sessions = new Map<string, Session>();
  const audioHandlers = new Map<string, Set<(samples: Int16Array) => void>>();
  const changeListeners = new Set<() => void>();
  const eventListeners = new Set<(deviceId: string, event: DeviceEvent) => void>();
  const inUseListeners = new Set<(deviceId: string) => void>();
  /** When each device last said the user is using it. */
  const lastInUse = new Map<string, number>();
  const speakingHandlers = new Set<(deviceId: string, speaking: boolean) => void>();
  const activePlayback = new Map<string, number>();
  let nextPhotoId = 1;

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

  /**
   * Resolves once the device's call is up, so speech has somewhere to go, or once `signal` says
   * the speech isn't wanted any more. Rejects when no call comes up in time.
   */
  const callReady = (deviceId: string, session: Session, signal?: AbortSignal) => {
    if (session.peer !== undefined || signal?.aborted === true) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        session.callWaiters.delete(waiter);
        signal?.removeEventListener("abort", stopped);
      };
      const waiter = {
        resolve() {
          settle();
          resolve();
        },
        reject(error: Error) {
          settle();
          reject(error);
        },
      };
      const stopped = () => waiter.resolve();
      const timer = setTimeout(
        () => waiter.reject(new Error(`Device ${deviceId} has no audio connection`)),
        CALL_WAIT_MS,
      );
      session.callWaiters.add(waiter);
      signal?.addEventListener("abort", stopped, { once: true });
    });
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
    async takePhoto(deviceId) {
      const session = sessions.get(deviceId);
      if (session === undefined) throw new Error(`Device ${deviceId} is not connected`);
      if (session.status.photos !== true || !session.status.camera) return undefined;
      const photoId = nextPhotoId;
      nextPhotoId = (nextPhotoId % 0xffffffff) + 1;
      return new Promise<Photo>((resolve, reject) => {
        const timer = setTimeout(() => {
          session.photos.delete(photoId);
          reject(new Error(`Device ${deviceId} didn't send its photo in time`));
        }, PHOTO_WAIT_MS);
        session.photos.set(photoId, {
          resolve(photo) {
            clearTimeout(timer);
            resolve(photo);
          },
          reject(error) {
            clearTimeout(timer);
            reject(error);
          },
        });
        session.connection.sendJson({ type: "take-photo", photoId });
      });
    },
  };

  const playsLines = (deviceId: string) => sessions.get(deviceId)?.player !== undefined;

  const audioSink: AudioSink = {
    async play(deviceId: string, audio: AudioStream, signal?: AbortSignal) {
      const session = sessions.get(deviceId);
      if (session === undefined) throw new Error(`Device ${deviceId} is not connected`);
      const player = session.player;
      if (player !== undefined) {
        if (signal?.aborted === true) return;
        setSpeaking(deviceId, 1);
        try {
          await player.play(audio, signal);
        } finally {
          setSpeaking(deviceId, -1);
        }
        return;
      }
      await callReady(deviceId, session, signal);
      if (signal?.aborted === true) return;
      // Varys's own line plays at the device's own volume.
      void session.peer?.quieter?.(false);
      const stream = session.mixer.open();
      const chunks = audio[Symbol.asyncIterator]();
      // Stopped: what is queued is dropped at once, and nothing more is read or waited for.
      let stop = () => {};
      const stopped = new Promise<void>((resolve) => {
        stop = resolve;
      });
      signal?.addEventListener("abort", stop, { once: true });
      setSpeaking(deviceId, 1);
      try {
        const playing = feed(stream, chunks);
        // Once stopped, the stream fails what is still read into it: expected, not worth a
        // report. Any other failure still comes through the race.
        playing.catch(() => {});
        // The device leaving or its call dropping fails the stream; that ends playback now,
        // not once the provider gets round to its next chunk.
        const failed = new Promise<never>((_, reject) => {
          stream.played.catch(reject);
        });
        failed.catch(() => {});
        await Promise.race([playing, stopped, failed]);
      } finally {
        signal?.removeEventListener("abort", stop);
        stream.close();
        // A provider still making more speech hears that nobody wants it.
        void chunks.return?.()?.catch(() => {});
        setSpeaking(deviceId, -1);
        if (stream.gaps > 0) {
          options.log?.(
            deviceId,
            `ran out of Varys's speech ${stream.gaps} time${stream.gaps === 1 ? "" : "s"} while playing it; the audio arrived too slowly`,
          );
        }
      }
    },
    playsLines,
  };

  return {
    frameSource,
    audioSink,
    speaking: {
      isSpeaking: (deviceId) => {
        const session = sessions.get(deviceId);
        if (session === undefined) return false;
        // A player says nothing of its audio: it speaks for as long as it plays a line.
        return session.player === undefined
          ? session.mixer.speaking()
          : activePlayback.has(deviceId);
      },
      duck: (deviceId, ducked) => sessions.get(deviceId)?.mixer.duck(ducked),
      quieter(deviceId, on) {
        const session = sessions.get(deviceId);
        if (session?.player?.quieter !== undefined) void session.player.quieter(on);
        else void session?.peer?.quieter?.(on);
      },
      onSpeaking(handler) {
        speakingHandlers.add(handler);
        return () => speakingHandlers.delete(handler);
      },
    },
    attach(deviceId, connection, status) {
      const session: Session = {
        connection,
        status: status ?? { camera: false, microphone: false },
        received: [],
        mixer: createMixer({ now, playoutMs: PLAYOUT_MS }),
        callWaiters: new Set(),
        photos: new Map(),
        events: { left: EVENT_BURST, at: now(), dropped: false },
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
          const size = jpegSize(jpeg);
          if (size !== undefined) session.size = size;
          if (session.frame !== undefined && at - session.frame.at < MIN_FRAME_INTERVAL_MS) return;
          session.frame = { jpeg, at };
        },
        photo(photoId, jpeg, preview) {
          const waiter = session.photos.get(photoId);
          if (waiter === undefined) return;
          session.photos.delete(photoId);
          // Without a preview of its own, the newest frame shows the same moment.
          waiter.resolve({
            jpeg,
            preview: preview.byteLength > 0 ? preview : (session.frame?.jpeg ?? jpeg),
          });
        },
        photoFailed(photoId, reason) {
          const waiter = session.photos.get(photoId);
          if (waiter === undefined) return;
          session.photos.delete(photoId);
          waiter.reject(new Error(reason ?? `Device ${deviceId} couldn't take the photo`));
        },
        status(status) {
          if (!current()) return;
          session.status = status;
          if (!status.camera) delete session.frame;
          changed();
        },
        call(peer) {
          if (!current()) {
            peer.close();
            return;
          }
          const previous = session.peer;
          session.peer = peer;
          previous?.close();
          const live = () => current() && session.peer === peer;
          const hear = createMicrophoneInput((samples) => {
            if (!live()) return;
            for (const handler of audioHandlers.get(deviceId) ?? []) handler(samples);
          });
          // A device that hears its own speaker would hand Varys's voice back as the user's,
          // so while Varys talks there, through the call or a player of its own, it hears
          // silence instead. A device may find out only once it runs whether it cancels echo.
          let deafUntil = 0;
          const heard = (samples: Int16Array) => {
            if (peer.echoCancelling !== false) {
              hear(samples);
              return;
            }
            const at = now();
            const playing = session.player !== undefined && activePlayback.has(deviceId);
            if (session.mixer.speaking() || playing) deafUntil = at + ECHO_TAIL_MS;
            hear(at < deafUntil ? new Int16Array(samples.length) : samples);
          };
          peer.onClose(() => {
            if (session.peer !== peer) return;
            delete session.peer;
            session.mixer.fail(new Error(`Device ${deviceId} lost its audio connection`));
            // The speaker moves to a device that can still be heard.
            if (current()) changed();
          });
          peer.start({
            nextFrame: () => (live() ? session.mixer.nextFrame() : new Int16Array(FRAME_SAMPLES)),
            heard,
          });
          for (const waiter of session.callWaiters) waiter.resolve();
          session.callWaiters.clear();
          changed();
        },
        player(player) {
          if (!current()) return;
          session.player = player;
          changed();
        },
        event(event) {
          if (!current()) return;
          const at = now();
          const allowance = session.events;
          const earned = Math.floor((at - allowance.at) / EVENT_EVERY_MS);
          if (earned > 0) {
            allowance.left = Math.min(EVENT_BURST, allowance.left + earned);
            allowance.at += earned * EVENT_EVERY_MS;
          }
          if (allowance.left === 0) {
            if (!allowance.dropped) options.log?.(deviceId, "sends events too fast; dropped some");
            allowance.dropped = true;
            return;
          }
          allowance.left -= 1;
          allowance.dropped = false;
          // The picture of it, sent just before it, kept even when it came too soon after the
          // frame before to be kept then. An older one is of something else.
          const sent = session.received.at(-1);
          if (
            sent !== undefined &&
            at - sent.at <= EVENT_PICTURE_MS &&
            session.lastReceived !== undefined &&
            session.frame?.jpeg !== session.lastReceived
          ) {
            session.frame = { jpeg: session.lastReceived, at: sent.at };
          }
          for (const listener of eventListeners) listener(deviceId, event);
        },
        inUse() {
          if (!current()) return;
          session.touched = true;
          const at = now();
          if (at - (lastInUse.get(deviceId) ?? Number.NEGATIVE_INFINITY) < IN_USE_EVERY_MS) return;
          lastInUse.set(deviceId, at);
          for (const listener of inUseListeners) listener(deviceId);
        },
        detach() {
          const error = new Error(`Device ${deviceId} disconnected during playback`);
          session.mixer.fail(error);
          for (const waiter of session.callWaiters) waiter.reject(error);
          session.callWaiters.clear();
          for (const waiter of session.photos.values()) {
            waiter.reject(new Error(`Device ${deviceId} disconnected before sending its photo`));
          }
          session.photos.clear();
          const peer = session.peer;
          delete session.peer;
          peer?.close();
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
    playsLines,
    calling: (deviceId) => {
      const session = sessions.get(deviceId);
      return session?.peer !== undefined || session?.player !== undefined;
    },
    inHand: (deviceId) => {
      const session = sessions.get(deviceId);
      return session?.touched === true && session.peer !== undefined;
    },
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
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onInUse(listener) {
      inUseListeners.add(listener);
      return () => inUseListeners.delete(listener);
    },
  };
}
