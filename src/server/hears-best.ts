import { rms, rmsDb } from "../voice/audio.js";

// Which of a place's microphones hears a sound best, so the place listens where the user is.
// Every microphone knows its own room's quiet, and a sound is judged by how far above that quiet
// each one hears it, the way Echo devices rank each other by signal to noise (Amazon's "ESP"):
// microphones differ in gain, so loudness alone would favour the most sensitive. The microphone
// in use keeps the place unless another hears clearly better, as room trackers such as Bermuda
// keep the current room unless a challenger is clearly closer, so the place doesn't flip between
// two that hear about the same.

/** How long a sound is judged over: the first syllable of "Hey Varys". */
const windowMs = 300;
/** A sound this far above a microphone's quiet is someone talking near it. */
const soundDb = 10;
/** Another microphone takes over only when it hears this much better than the one in use. */
export const marginDb = 6;
/**
 * Someone talking close to any microphone is at least this far above its quiet: beyond it, only
 * the margin tells, so a microphone whose quiet is deeper than the room's doesn't win.
 */
const mostAboveDb = 30;
/** The quiet is the 10th percentile of the last 10 s, in tenths of a second. */
const quietSliceMs = 100;
const quietSlices = 100;
const quietPercentile = 0.1;
/** A microphone heard for less than this has no quiet of its own yet. */
const quietAfterSlices = 20;
/**
 * A quieter room than this is a noise canceller's silence, such as a phone's, not the room's:
 * against it, that microphone would hear everything far above its quiet.
 */
const quietestDb = -60;

export interface Heard {
  deviceId: string;
  /** How far above its quiet the microphone hears what is going on now, in dB. */
  aboveQuietDb: number;
}

export interface HearsBest {
  /**
   * A piece of a microphone's audio, ending at `at`. Whether it is a sound, clearly above the
   * microphone's quiet: only then may another microphone have come to hear better.
   */
  heard(deviceId: string, audio: Int16Array, at: number): boolean;
  /**
   * The microphone that hears what is going on now clearly better than `current`, if one does;
   * with what each heard, for the log.
   */
  better(current: string, at: number): { best: Heard; current: Heard } | undefined;
  forget(deviceId: string): void;
}

interface Microphone {
  /** The loudness of each of the last few seconds' tenths, for the quiet. */
  slices: number[];
  /** The room's quiet as this microphone hears it, once it has heard enough of it. */
  quietDb?: number;
  /** The tenth of a second going on now: its summed squares and samples. */
  slice: { squares: number; samples: number };
  /** Recent pieces: when each ended, and its loudness. */
  pieces: { at: number; levelDb: number }[];
}

export function createHearsBest(sampleRate = 16_000): HearsBest {
  const microphones = new Map<string, Microphone>();
  const sliceSamples = (sampleRate * quietSliceMs) / 1000;

  const quietOf = (microphone: Microphone): number | undefined => {
    if (microphone.slices.length < quietAfterSlices) return undefined;
    const sorted = [...microphone.slices].sort((a, b) => a - b);
    const quiet = sorted[Math.floor(sorted.length * quietPercentile)] ?? quietestDb;
    return Math.max(quiet, quietestDb);
  };

  const now = (deviceId: string, at: number): Heard => {
    const microphone = microphones.get(deviceId);
    const quiet = microphone?.quietDb;
    const recent = microphone?.pieces.filter((piece) => at - piece.at < windowMs) ?? [];
    if (quiet === undefined || recent.length === 0) return { deviceId, aboveQuietDb: 0 };
    const above = recent.map((piece) => Math.min(mostAboveDb, Math.max(0, piece.levelDb - quiet)));
    return { deviceId, aboveQuietDb: above.reduce((sum, each) => sum + each, 0) / above.length };
  };

  return {
    heard(deviceId, audio, at) {
      const microphone = microphones.get(deviceId) ?? {
        slices: [],
        slice: { squares: 0, samples: 0 },
        pieces: [],
      };
      microphones.set(deviceId, microphone);
      const level = rms(audio);
      const pieceDb = rmsDb(level);
      microphone.pieces.push({ at, levelDb: pieceDb });
      while ((microphone.pieces[0]?.at ?? at) <= at - windowMs) microphone.pieces.shift();
      const quiet = microphone.quietDb;
      microphone.slice.squares += level * level * audio.length;
      microphone.slice.samples += audio.length;
      if (microphone.slice.samples >= sliceSamples) {
        microphone.slices.push(
          rmsDb(Math.sqrt(microphone.slice.squares / microphone.slice.samples)),
        );
        if (microphone.slices.length > quietSlices) microphone.slices.shift();
        microphone.quietDb = quietOf(microphone);
        microphone.slice = { squares: 0, samples: 0 };
      }
      return quiet !== undefined && pieceDb - quiet >= soundDb;
    },
    better(current, at) {
      const here = now(current, at);
      let best: Heard | undefined;
      for (const deviceId of microphones.keys()) {
        if (deviceId === current) continue;
        const heard = now(deviceId, at);
        if (best === undefined || heard.aboveQuietDb > best.aboveQuietDb) best = heard;
      }
      if (best === undefined || best.aboveQuietDb < soundDb) return undefined;
      return best.aboveQuietDb >= here.aboveQuietDb + marginDb
        ? { best, current: here }
        : undefined;
    },
    forget(deviceId) {
      microphones.delete(deviceId);
    },
  };
}
