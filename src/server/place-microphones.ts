import type { AudioSource, Pcm16Mono16k } from "../core/providers.js";
import { ECHO_TAIL_MS, type SpeakingSignal } from "../sensors/hub.js";
import { createHearsBest, type HearsBest } from "./hears-best.js";

// What each place hears: the audio of the microphone it uses, handed to whoever listens to the
// place. A place with no microphone picked and several on listens to all of them, and moves to
// the one that hears a sound clearly best (see hears-best.ts), never while Varys talks there or
// a conversation is on; it hears again the moment before the sound, so the wake word on its way
// isn't cut. While a speaker in the room that no echo canceller knows of talks, such as a Google
// Home, the place hears silence instead of Varys's own voice.

/** A Cast speaker plays a moment after Varys sends it a line, and the room echoes on after. */
const switchEchoMs = 700;
/** How much of a microphone's last moments a place hears again when it takes over: 0.6 s. */
const replaySamples = 9600;

/** A device as a place's microphones need it: which one, and its name for the log. */
interface Device {
  id: string;
  name: string;
}

function samplesIn(pieces: readonly Int16Array[]): number {
  return pieces.reduce((sum, piece) => sum + piece.length, 0);
}

export interface PlaceMicrophonesOptions {
  /** Every device's microphone, by device id. */
  microphones: AudioSource;
  speaking: SpeakingSignal;
  /** The device a place uses for hearing or speaking now. */
  using: (place: string, role: "microphone" | "speaker") => Device | undefined;
  /** The devices of a place, for the log. */
  members: (place: string) => Device[];
  /** The microphones on in a place that it may compare: none while one is picked. */
  comparable: (place: string) => Device[];
  /** How the log names a place: nothing when there is only one. */
  where: (place: string) => string;
  /** See `PlacesOptions.roomSpeaker`. */
  roomSpeaker?: (deviceId: string) => boolean;
  /** See `PlacesOptions.steady`. */
  steady?: (place: string) => boolean;
  /** Picks every place's devices again, once another microphone hears best. */
  refresh: () => void;
  log: (line: string) => void;
  now: () => number;
}

export interface PlaceMicrophones {
  /** Hears a place: the audio of its microphone in use, whichever that is now. */
  listen(place: string, handler: (audio: Pcm16Mono16k) => void): () => void;
  /** Hears from what the place uses now; call it after its devices change. */
  follow(place: string): void;
  /** The microphone that last heard a sound clearly best in a place, while it compares them. */
  best(place: string): string | undefined;
  /** The microphone that hears what is going on now clearly better than `current`, if one does. */
  hearsBetter(place: string, current: string): string | undefined;
  /** The user went to a device: a place that compares its microphones listens to the one there. */
  userWent(there: (device: Device) => boolean): void;
  close(): void;
}

export function createPlaceMicrophones(options: PlaceMicrophonesOptions): PlaceMicrophones {
  const { using, now, log } = options;
  const micHandlers = new Map<string, Set<(audio: Pcm16Mono16k) => void>>();
  /** What each place hears from: its microphone in use, or every one it compares. */
  const micFeeds = new Map<string, Map<string, () => void>>();
  /** How each place compares its microphones, while it does. */
  const comparisons = new Map<string, HearsBest>();
  /** The microphone that last heard a sound clearly best in each place. */
  const heardBest = new Map<string, string>();
  /** The last moments each compared microphone heard, to listen from when it takes over. */
  const recent = new Map<string, Pcm16Mono16k[]>();
  /** Until when each place's microphones may still hear Varys, and so aren't compared. */
  const varysUntil = new Map<string, number>();
  /** Until when a place's microphone hears silence, after a speaker in the room talked. */
  const deafUntil = new Map<string, number>();

  /**
   * The microphones the place compares to hear where the user is: none while one is picked,
   * fewer than two are on, or no one listens.
   */
  const compared = (place: string): Device[] => {
    if (!micHandlers.has(place)) return [];
    const able = options.comparable(place);
    return able.length > 1 ? able : [];
  };

  /** Whether Varys's own voice may be in the place's microphones now. */
  const hearsVarys = (place: string): boolean => {
    const speaker = using(place, "speaker")?.id;
    const at = now();
    if (speaker !== undefined && options.speaking.isSpeaking(speaker)) {
      varysUntil.set(place, at + ECHO_TAIL_MS + switchEchoMs);
    }
    return at < (varysUntil.get(place) ?? 0);
  };

  /** Hands what a microphone heard to the place's listeners, if it is the one in use. */
  const deliver = (place: string, deviceId: string, audio: Pcm16Mono16k) => {
    const handlers = micHandlers.get(place);
    if (handlers === undefined || using(place, "microphone")?.id !== deviceId) return;
    // While a speaker in the room talks, the microphone hears silence instead of Varys.
    const speaker = using(place, "speaker")?.id;
    if (speaker !== undefined && speaker !== deviceId && options.roomSpeaker?.(speaker) === true) {
      const at = now();
      if (options.speaking.isSpeaking(speaker)) deafUntil.set(place, at + ECHO_TAIL_MS);
      if (at < (deafUntil.get(place) ?? 0)) {
        const quiet = new Int16Array(audio.length);
        for (const handler of handlers) handler(quiet);
        return;
      }
    }
    for (const handler of handlers) handler(audio);
  };

  /**
   * A piece from one of the microphones a place compares: when another hears a sound clearly
   * better than the one in use, the place listens there instead, from just before the sound
   * began, so the wake word on its way isn't cut. Never while Varys talks or a conversation is
   * on.
   */
  const compare = (place: string, deviceId: string, audio: Pcm16Mono16k) => {
    const at = now();
    const comparison = comparisons.get(place);
    const held = recent.get(`${place}\n${deviceId}`) ?? [];
    held.push(audio);
    while (held.length > 1 && samplesIn(held) - (held[0]?.length ?? 0) >= replaySamples) {
      held.shift();
    }
    recent.set(`${place}\n${deviceId}`, held);
    if (comparison === undefined || hearsVarys(place)) return;
    if (!comparison.heard(deviceId, audio, at)) return;
    const current = using(place, "microphone")?.id;
    if (current === undefined || options.steady?.(place) === false) return;
    const better = comparison.better(current, at);
    if (better === undefined) return;
    const { best } = better;
    // Already the place's pick, but not one it can listen to now, e.g. one used only when picked.
    if (heardBest.get(place) === best.deviceId) return;
    heardBest.set(place, best.deviceId);
    options.refresh();
    if (using(place, "microphone")?.id !== best.deviceId) return;
    const name = (id: string) =>
      options.members(place).find((device) => device.id === id)?.name ?? id;
    log(
      `${options.where(place)}${name(best.deviceId)} hears best ` +
        `(${Math.round(best.aboveQuietDb)} dB over its quiet, ` +
        `${name(current)} ${Math.round(better.current.aboveQuietDb)} dB)`,
    );
    // Up to the piece in hand, when it is the new microphone's: it goes on as any other.
    const handlers = [...(micHandlers.get(place) ?? [])];
    const again = recent.get(`${place}\n${best.deviceId}`) ?? [];
    for (const piece of deviceId === best.deviceId ? again.slice(0, -1) : again) {
      for (const handler of handlers) handler(piece);
    }
  };

  const follow = (place: string) => {
    const handlers = micHandlers.get(place);
    const microphones = compared(place);
    const heard = using(place, "microphone")?.id;
    const wanted = new Set(
      microphones.length > 0
        ? microphones.map((device) => device.id)
        : handlers === undefined || heard === undefined
          ? []
          : [heard],
    );
    if (microphones.length === 0) {
      comparisons.delete(place);
      heardBest.delete(place);
    } else if (!comparisons.has(place)) comparisons.set(place, createHearsBest());
    const feeds = micFeeds.get(place) ?? new Map<string, () => void>();
    for (const [deviceId, stop] of feeds) {
      if (wanted.has(deviceId)) continue;
      stop();
      feeds.delete(deviceId);
      comparisons.get(place)?.forget(deviceId);
      recent.delete(`${place}\n${deviceId}`);
      if (heardBest.get(place) === deviceId) heardBest.delete(place);
    }
    for (const deviceId of wanted) {
      if (feeds.has(deviceId)) continue;
      const stop = options.microphones.onAudio(deviceId, (audio) => {
        if (comparisons.has(place)) compare(place, deviceId, audio);
        deliver(place, deviceId, audio);
      });
      feeds.set(deviceId, stop);
    }
    if (feeds.size === 0) micFeeds.delete(place);
    else micFeeds.set(place, feeds);
  };

  return {
    listen(place, handler) {
      const handlers = micHandlers.get(place) ?? new Set();
      handlers.add(handler);
      micHandlers.set(place, handlers);
      follow(place);
      return () => {
        handlers.delete(handler);
        if (handlers.size === 0) micHandlers.delete(place);
        follow(place);
      };
    },
    follow,
    best: (place) => heardBest.get(place),
    hearsBetter: (place, current) => comparisons.get(place)?.better(current, now())?.best.deviceId,
    userWent(there) {
      for (const place of comparisons.keys()) {
        if (options.steady?.(place) === false) continue;
        const near = compared(place).find(there);
        if (near !== undefined) heardBest.set(place, near.id);
      }
    },
    close() {
      for (const feeds of micFeeds.values()) for (const stop of feeds.values()) stop();
      micFeeds.clear();
      micHandlers.clear();
    },
  };
}
