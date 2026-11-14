import type { Pcm16Mono16k } from "../core/providers.js";
import { createSoundWatcher, type SoundTagger, type SoundWatcherOptions } from "./sounds.js";

/**
 * Measures how well Varys hears everyday sounds by playing real recordings to the same sound
 * watcher `varys start` uses, as a microphone would, with a clock that runs as fast as the
 * model does. `scripts/eval-sounds.mjs` runs it on a folder of clips; nothing here is shipped
 * audio, and nothing is kept.
 */

/** A recording at 16 kHz, one channel. */
export interface Clip {
  name: string;
  samples: Pcm16Mono16k;
}

/** How the watcher is set up for a run, e.g. which sounds it listens for. */
export type WatcherSettings = Omit<SoundWatcherOptions, "tagger" | "publish" | "now">;

export interface HeardEvent {
  event: string;
  /** Seconds into what was played. */
  at: number;
}

const sampleRate = 16_000;
/** A tenth of a second, the size the phone and the Mac send. */
const chunkSamples = 1600;
/** Everyday noise under a sound is played at half its level, about 6 dB down. */
const bedGain = 0.5;

/** A fresh watcher, fed audio a tenth of a second at a time. */
function listener(tagger: SoundTagger, settings: WatcherSettings) {
  let clock = 0;
  const heard: HeardEvent[] = [];
  const watcher = createSoundWatcher({
    ...settings,
    tagger,
    publish: (event) => heard.push({ event: event.name, at: clock / 1000 }),
    now: () => clock,
  });
  return {
    heard,
    seconds: () => clock / 1000,
    play(samples: Pcm16Mono16k) {
      for (let start = 0; start < samples.length; start += chunkSamples) {
        const chunk = samples.subarray(start, start + chunkSamples);
        clock += (chunk.length / sampleRate) * 1000;
        watcher.accept("eval", chunk);
      }
    },
  };
}

/**
 * The clips one after another, again from the first, until it lasts `seconds`. With `from`, it
 * starts that many seconds into them, so each sound can have a different part of a song under it.
 */
export function loop(clips: readonly Clip[], seconds: number, from = 0): Pcm16Mono16k {
  const length = Math.round(seconds * sampleRate);
  const out = new Int16Array(length);
  const total = clips.reduce((sum, clip) => sum + clip.samples.length, 0);
  if (total === 0) return out;
  let skip = Math.round(from * sampleRate) % total;
  let at = 0;
  for (let i = 0; at < length; i = (i + 1) % clips.length) {
    const samples = clips[i]?.samples ?? new Int16Array(0);
    const start = Math.min(skip, samples.length);
    skip -= start;
    const take = samples.subarray(start, start + length - at);
    out.set(take, at);
    at += take.length;
  }
  return out;
}

/** The sound with the noise under it at half level. */
function mix(sound: Pcm16Mono16k, bed: Pcm16Mono16k): Pcm16Mono16k {
  const out = new Int16Array(sound.length);
  for (let i = 0; i < sound.length; i += 1) {
    const value = (sound[i] ?? 0) + (bed[i] ?? 0) * bedGain;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(value)));
  }
  return out;
}

function scaled(samples: Pcm16Mono16k, gain: number): Pcm16Mono16k {
  return samples.map((value) => Math.round(value * gain));
}

export interface RoomResult {
  room: string;
  seconds: number;
  /** Everything the watcher fired: in everyday noise, each one is a false alarm. */
  alarms: HeardEvent[];
}

/**
 * Plays a room's everyday noise, its clips over and over for at least `seconds`, the way a TV
 * or a vacuum cleaner goes on for minutes. Any event the watcher fires is a false alarm.
 */
export function evaluateRoom(
  room: string,
  clips: readonly Clip[],
  tagger: SoundTagger,
  settings: WatcherSettings = {},
  seconds = 180,
): RoomResult {
  const ears = listener(tagger, settings);
  ears.play(loop(clips, seconds));
  return { room, seconds: ears.seconds(), alarms: ears.heard };
}

export interface SoundResult {
  event: string;
  clip: string;
  /** The room it was played in, or undefined for a quiet room. */
  room: string | undefined;
  heard: boolean;
  /** Seconds from the clip's start to the event, when heard. */
  after?: number;
  /** Other events fired while it played: false alarms. */
  others: HeardEvent[];
}

/**
 * Plays one recording of a sound, e.g. a knock, the way it happens at home: after a minute of
 * the room's noise (or of quiet), with the noise going on under it, then two seconds more.
 * Heard when the watcher fires the expected event during the clip or just after. The noise
 * starts `from` seconds into the room's recordings.
 */
export function evaluateSound(
  event: string,
  clip: Clip,
  tagger: SoundTagger,
  settings: WatcherSettings = {},
  room?: { name: string; clips: readonly Clip[]; from?: number },
  warmSeconds = 60,
): SoundResult {
  const clipSeconds = clip.samples.length / sampleRate;
  const tailSeconds = 2;
  const total = warmSeconds + clipSeconds + tailSeconds;
  const bed =
    room === undefined
      ? new Int16Array(Math.round(total * sampleRate))
      : loop(room.clips, total, room.from);
  const ears = listener(tagger, settings);
  const clipStart = Math.round(warmSeconds * sampleRate);
  const clipEnd = clipStart + clip.samples.length;
  ears.play(scaled(bed.subarray(0, clipStart), bedGain));
  ears.play(mix(clip.samples, bed.subarray(clipStart, clipEnd)));
  ears.play(scaled(bed.subarray(clipEnd), bedGain));
  const fired = ears.heard.find((heard) => heard.event === event && heard.at > warmSeconds);
  return {
    event,
    clip: clip.name,
    room: room?.name,
    heard: fired !== undefined,
    ...(fired === undefined ? {} : { after: fired.at - warmSeconds }),
    others: ears.heard.filter((heard) => heard.event !== event),
  };
}

function percent(part: number, whole: number): string {
  return whole === 0 ? "-" : `${Math.round((part / whole) * 100)}%`;
}

/** The results in plain words: false alarms per hour, then how often each sound was heard. */
export function summarize(rooms: readonly RoomResult[], sounds: readonly SoundResult[]): string {
  const lines: string[] = [];
  const hours = rooms.reduce((sum, room) => sum + room.seconds, 0) / 3600;
  const alarms = rooms.flatMap((room) =>
    room.alarms.map((alarm) => ({ ...alarm, room: room.room })),
  );
  if (rooms.length > 0) {
    const perHour = hours === 0 ? 0 : alarms.length / hours;
    lines.push(
      `False alarms in everyday noise: ${alarms.length} in ${hours.toFixed(1)} h of ${rooms.length} rooms (${perHour.toFixed(1)} per hour)`,
    );
    const byRoom = new Map<string, Map<string, number>>();
    for (const alarm of alarms) {
      const counts = byRoom.get(alarm.room) ?? new Map<string, number>();
      counts.set(alarm.event, (counts.get(alarm.event) ?? 0) + 1);
      byRoom.set(alarm.room, counts);
    }
    for (const [room, counts] of byRoom) {
      const what = [...counts].map(([event, count]) => `${event} x${count}`).join(", ");
      lines.push(`  ${room}: ${what}`);
    }
  }
  if (sounds.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("Heard            quiet room    under noise   false alarms meanwhile");
    const events = [...new Set(sounds.map((sound) => sound.event))].sort();
    for (const event of events) {
      const quiet = sounds.filter((sound) => sound.event === event && sound.room === undefined);
      const noisy = sounds.filter((sound) => sound.event === event && sound.room !== undefined);
      const cell = (results: SoundResult[]) => {
        const heard = results.filter((result) => result.heard).length;
        return `${heard}/${results.length} ${percent(heard, results.length)}`.padEnd(14);
      };
      const others = sounds
        .filter((sound) => sound.event === event)
        .reduce((sum, sound) => sum + sound.others.length, 0);
      lines.push(`  ${event.padEnd(15)}${cell(quiet)}${cell(noisy)}${others}`);
    }
  }
  return lines.join("\n");
}
