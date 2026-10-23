import type { Pcm16Mono16k } from "../core/providers.js";
import type { SpeechDetector } from "./speech-detector.js";

// Outside a conversation, clear close speech gets Varys's attention without the wake word; in
// one, the user talking over Varys stops it. Both need to tell the user, close to the device,
// from a TV across the room, music, or Varys's own voice left over after echo cancellation.
// The browser's gain control evens out loudness over time, so loudness is judged against the
// room's own quiet as well as on its own.

/** What one piece of microphone audio holds. */
export interface Heard {
  /** Someone is talking in it, as far as a speech detector can tell. */
  speech: boolean;
  /** Its loudness in dB below full scale: 0 is the loudest, -96 silence. */
  levelDb: number;
}

/** Hears one device's microphone piece by piece; it may keep state between pieces. */
export type Ears = (audio: Pcm16Mono16k) => Heard;

/** A stretch of speech, ended by a pause. */
export interface Utterance {
  startedAt: number;
  endedAt: number;
  /** Clear and close to the device: words, loud, and well above the room's quiet. */
  close: boolean;
  /** Sound filled the room before it, as when a TV or music is on. */
  busyRoom: boolean;
  /** Why it wasn't close, for the trace. */
  why?: string;
  /** Its audio, with a moment from before it started. */
  audio: Pcm16Mono16k[];
}

export interface Hearing {
  /** Takes the next piece of audio. */
  accept(audio: Pcm16Mono16k): void;
  /** How much close speech the utterance going on now holds, in milliseconds. */
  closeSpeechMs(): number;
  /** The audio of the utterance going on now, from a moment before it started. */
  current(): Pcm16Mono16k[];
  /** When close speech was last heard, if ever. */
  lastCloseAt(): number | undefined;
}

/** Close speech is at least this loud, whatever the room. */
export const closeMinDb = -35;
/** ...and this much louder than the room's quiet. */
export const closeAboveRoomDb = 20;
/** Shorter than this is a cough, a word from another room, a door. */
const minCloseMs = 250;
/** A pause this long ends an utterance. */
const endPauseMs = 700;
/** Longer than this without a pause is TV, music or a podcast, not someone asking. */
const maxUtteranceMs = 20_000;
/** Kept from before speech starts, so its first word isn't cut. */
const beforeMs = 300;
/** How far back the room's quiet and how busy it was are judged. */
const roomMs = 30_000;
const busyWindowMs = 20_000;
/** Speech in more than this share of the time before means something is playing. */
const busyShare = 0.6;
const sampleRate = 16_000;

/** RMS loudness of 16-bit samples in dB below full scale. */
export function levelDb(samples: Pcm16Mono16k): number {
  if (samples.length === 0) return -96;
  let sum = 0;
  for (const value of samples) sum += value * value;
  const rms = Math.sqrt(sum / samples.length) / 0x8000;
  return rms <= 0 ? -96 : Math.max(-96, 20 * Math.log10(rms));
}

/**
 * Ears from a speech detector (Silero) and loudness. Without a detector, loud enough sound
 * counts as speech, which music does too; the words still have to make sense later on.
 */
export function createEars(detector?: SpeechDetector): Ears {
  return (audio) => {
    const level = levelDb(audio);
    if (detector === undefined) return { speech: level >= closeMinDb - 10, levelDb: level };
    const floats = new Float32Array(audio.length);
    for (let i = 0; i < audio.length; i++) floats[i] = (audio[i] ?? 0) / 0x8000;
    detector.accept(floats);
    return { speech: detector.speaking, levelDb: level };
  };
}

interface Piece {
  at: number;
  ms: number;
  heard: Heard;
}

/**
 * Follows one device's microphone and tells close speech from the rest. `onUtterance` gets
 * each utterance once a pause, or the microphone going quiet, ends it.
 */
export function createHearing(
  ears: Ears,
  onUtterance: (utterance: Utterance) => void,
  now: () => number = Date.now,
): Hearing {
  /** Recent pieces, for the room's quiet and how busy it was. */
  const room: Piece[] = [];
  let before: Pcm16Mono16k[] = [];
  let beforeLength = 0;
  let utterance:
    | { startedAt: number; audio: Pcm16Mono16k[]; closeMs: number; ms: number; quietMs: number }
    | undefined;
  let busyBefore = false;
  let lastClose: number | undefined;
  let lastPieceEnd: number | undefined;
  /** Ends the utterance when no more audio comes, e.g. the page stopped sending. */
  let silence: ReturnType<typeof setTimeout> | undefined;

  /** The quiet of the room: how loud it is while nobody talks. */
  const roomQuiet = () => {
    const levels = room
      .filter((piece) => !piece.heard.speech)
      .map((piece) => piece.heard.levelDb)
      .sort((a, b) => a - b);
    return levels[Math.floor(levels.length / 2)] ?? -96;
  };

  const busy = () => {
    const since = now() - busyWindowMs;
    let total = 0;
    let speech = 0;
    for (const piece of room) {
      if (piece.at < since) continue;
      total += piece.ms;
      if (piece.heard.speech) speech += piece.ms;
    }
    return total >= busyWindowMs / 2 && speech / total > busyShare;
  };

  const end = () => {
    clearTimeout(silence);
    const ended = utterance;
    utterance = undefined;
    if (ended === undefined) return;
    const speechMs = ended.ms - ended.quietMs;
    let why: string | undefined;
    if (speechMs > maxUtteranceMs) {
      why = `it went on for ${Math.round(speechMs / 1000)}s without a pause, like TV or music`;
    } else if (ended.closeMs < minCloseMs) {
      why = "it was quiet or far away, like another room, a TV or music";
    }
    onUtterance({
      startedAt: ended.startedAt,
      endedAt: now(),
      close: why === undefined,
      busyRoom: busyBefore,
      ...(why === undefined ? {} : { why }),
      audio: ended.audio,
    });
  };

  return {
    accept(audio) {
      const ms = (audio.length / sampleRate) * 1000;
      const heard = ears(audio);
      const at = now();
      // Time without audio is time nothing was heard.
      const gap = lastPieceEnd === undefined ? 0 : at - ms - lastPieceEnd;
      lastPieceEnd = at;
      if (gap >= ms) {
        room.push({ at: at - ms, ms: gap, heard: { speech: false, levelDb: -96 } });
        before = [];
        beforeLength = 0;
        if (gap >= endPauseMs) end();
      }
      const quiet = roomQuiet();
      const close = heard.speech && heard.levelDb >= Math.max(closeMinDb, quiet + closeAboveRoomDb);
      if (close) lastClose = at;
      if (heard.speech && utterance === undefined) {
        busyBefore = busy();
        utterance = { startedAt: at, audio: [...before], closeMs: 0, ms: 0, quietMs: 0 };
      }
      if (utterance !== undefined) {
        utterance.audio.push(audio);
        utterance.ms += ms;
        if (close) utterance.closeMs += ms;
        utterance.quietMs = heard.speech ? 0 : utterance.quietMs + ms;
        // Sound that never pauses is ended anyway, so it isn't kept forever.
        if (utterance.quietMs >= endPauseMs || utterance.ms > maxUtteranceMs + endPauseMs) {
          end();
        } else {
          clearTimeout(silence);
          silence = setTimeout(end, endPauseMs + ms);
          silence.unref?.();
        }
      }
      room.push({ at, ms, heard });
      while ((room[0]?.at ?? at) < at - roomMs) room.shift();
      before.push(audio);
      beforeLength += audio.length;
      while (
        before.length > 1 &&
        beforeLength - (before[0]?.length ?? 0) >= (beforeMs / 1000) * sampleRate
      ) {
        beforeLength -= before[0]?.length ?? 0;
        before = before.slice(1);
      }
    },
    closeSpeechMs: () => utterance?.closeMs ?? 0,
    current: () => utterance?.audio ?? [],
    lastCloseAt: () => lastClose,
  };
}

/** One piece of audio from the pieces of an utterance. */
export function joinAudio(pieces: Pcm16Mono16k[]): Pcm16Mono16k {
  const joined = new Int16Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
  let offset = 0;
  for (const piece of pieces) {
    joined.set(piece, offset);
    offset += piece.length;
  }
  return joined;
}
