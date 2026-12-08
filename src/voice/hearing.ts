import { defined } from "../core/defined.js";
import type { Pcm16Mono16k } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { levelDb, pcm16ToFloat } from "./audio.js";
import type { SpeechDetector } from "./speech-detector.js";
import type { VoiceCheck } from "./your-voice.js";

// Outside a conversation, clear close speech gets Varys's attention without the wake word; in
// one, the user talking over Varys stops it. Both need to tell the user, close to the device,
// from a TV across the room, music, or Varys's own voice left over after echo cancellation.
// The browser's gain control evens out loudness over time, so loudness is judged against the
// room's own quiet as well as on its own. Once Varys has learned the user's voice, it goes by
// the voice instead: a TV close to the microphone is loud, but it isn't the user.

/** What one piece of microphone audio holds. */
export interface Heard {
  /** Someone is talking in it, as far as a speech detector can tell. */
  speech: boolean;
  /** Its loudness in dB below full scale: 0 is the loudest, -96 silence. */
  levelDb: number;
}

/** Hears one device's microphone piece by piece; it may keep state between pieces. */
export type Ears = (audio: Pcm16Mono16k) => Heard;

/**
 * Whose voice a stretch of speech is in: the user's, someone else's (a TV, a guest), or
 * "unknown" when Varys hasn't learned the user's voice yet or there was too little to tell.
 */
export type WhoseVoice = "user" | "other" | "unknown";

/** A stretch of speech, ended by a pause. */
export interface Utterance {
  startedAt: number;
  endedAt: number;
  /** Clear and close to the device: words, loud, and well above the room's quiet. */
  close: boolean;
  /** Whose voice it was in. */
  voice: WhoseVoice;
  /** How alike it was to the user's voice at best, when that was checked. */
  voiceScore?: number;
  /** The user said it, as far as Varys can tell: in their voice, or close if it can't tell. */
  mine: boolean;
  /** Sound filled the room before it, as when a TV or music is on. */
  busyRoom: boolean;
  /** Why it wasn't close, for the trace. */
  why?: string;
  /** Its audio, with a moment from before it started. */
  audio: Pcm16Mono16k[];
  /** Only its speech, for telling whose voice it is. */
  speech: Pcm16Mono16k[];
}

/** Whether the user spoke lately, and if not, why it seems not. */
export interface HeardUser {
  heard: boolean;
  why: string;
  /**
   * Someone else's voice was heard, and not the user's: not only quiet or far away, which a
   * short word said across the room also is.
   */
  other?: boolean;
}

export interface Hearing {
  /** Takes the next piece of audio. */
  accept(audio: Pcm16Mono16k): void;
  /** How much close speech the utterance going on now holds, in milliseconds. */
  closeSpeechMs(): number;
  /** The audio of the utterance going on now, from a moment before it started. */
  current(): Pcm16Mono16k[];
  /**
   * The microphone's audio since `since`, at most the last `keptMs`, from a moment before the
   * first speech in it: what the user said in their turn, across its pauses.
   */
  audioSince(since: number): Pcm16Mono16k[];
  /** When close speech was last heard, if ever. */
  lastCloseAt(): number | undefined;
  /** When the user's voice was last heard, if ever. */
  lastUserAt(): number | undefined;
  /**
   * Whether the user spoke since then: in their voice once Varys knows it, else close to the
   * device. Words that reach Varys later, e.g. from the live voice, are the user's only if so.
   */
  userSince(since: number): HeardUser;
  /** Whose voice the utterance going on now is in, so far. */
  voiceNow(): WhoseVoice;
  /**
   * The utterance going on now, or one that just ended, was the user's, e.g. "Hey Varys":
   * Varys learns their voice from it, unless a TV or music was on.
   */
  vouch(): void;
  /** Varys learns the user's voice from an utterance known to be theirs. */
  learn(utterance: Utterance): void;
}

export interface HearingOptions {
  /** Tells the user's voice from others once it has learned it. */
  voice?: VoiceCheck;
  /**
   * The user may be talking over music or a TV: their voice is too drowned out to be sure, but
   * comes through more than the room's sound does on its own. Called as the speech goes on.
   */
  onMaybeUser?: () => void;
  trace?: (line: string) => void;
}

/** Close speech is at least this loud, whatever the room. */
export const closeMinDb = -35;
/** ...and this much louder than the room's quiet. */
const closeAboveRoomDb = 20;
/** Shorter than this is a cough, a word from another room, a door. */
const minCloseMs = 250;
/** A pause this long ends an utterance. */
const endPauseMs = 700;
/** Longer than this without a pause is TV, music or a podcast, not someone asking. */
const maxUtteranceMs = 20_000;
/** Kept from before speech starts, so its first word isn't cut. */
const beforeMs = 300;
/** How much of the microphone's audio is kept, for what the user said in their turn. */
export const keptMs = 8000;
/** How far back the room's quiet and how busy it was are judged. */
const roomMs = 30_000;
const busyWindowMs = 20_000;
/** Speech in more than this share of the time before means something is playing. */
const busyShare = 0.6;
const sampleRate = 16_000;
/** Speech at least this loud is checked for the user's voice, near or not. */
const voicedMinDb = closeMinDb - 10;
/**
 * Over music this alike to the user's voice may be them. On recordings of a user talking over
 * songs at the volume they were played, a voice this alike was theirs in 55% of 2-second checks
 * at even loudness and 25% when the song was 5 dB louder; other voices, the songs on their own
 * and other voices over the songs reached it in at most 1%.
 */
const maybeUserScore = 0.3;
/** Less speech than this is too little to tell a voice by. */
const voiceMinMs = 800;
/** This much speech tells a voice reliably. */
const voiceSureMs = 1500;
/** A check of the voice listens to the last this much speech. */
const voiceWindowMs = 2000;
/** In a long utterance, the voice is checked again after this much more speech. */
const voiceEveryMs = 1000;
/** Asked about the voice now, it is checked again after this much more speech. */
const askedEveryMs = 250;
/** "Hey Varys" heard this soon after an utterance ended still vouches for it. */
const vouchMs = 2000;
/**
 * The user's voice found in a long stretch of someone else's or of music is kept from this long
 * before the bit of speech that told it, so their first words aren't cut.
 */
const userLeadMs = 2000;
const farWhy = "it sounded far away, like a TV, music or someone else";

/**
 * Whose voice speech is in, from how alike it is to the user's and how long it is: a short bit
 * is only taken as someone else's if it is clearly unlike the user.
 */
function judgeVoice(score: number, ms: number, threshold: number): WhoseVoice {
  if (ms < voiceMinMs) return "unknown";
  if (score >= threshold) return "user";
  return ms >= voiceSureMs || score < threshold / 2 ? "other" : "unknown";
}

/**
 * Ears from a speech detector (Silero) and loudness. Without a detector, loud enough sound
 * counts as speech, which music does too; the words still have to make sense later on.
 */
export function createEars(detector?: SpeechDetector): Ears {
  return (audio) => {
    const level = levelDb(audio);
    if (detector === undefined) return { speech: level >= closeMinDb - 10, levelDb: level };
    detector.accept(pcm16ToFloat(audio));
    return { speech: detector.speaking, levelDb: level };
  };
}

interface Piece {
  at: number;
  ms: number;
  heard: Heard;
}

interface Going {
  startedAt: number;
  audio: Pcm16Mono16k[];
  closeMs: number;
  ms: number;
  quietMs: number;
  lastClose: number | undefined;
  speech: Pcm16Mono16k[];
  /** Where in `audio` each piece of `speech` is. */
  speechAt: number[];
  speechMs: number;
  /** How much of its speech had been heard when its voice was last checked. */
  checkedMs: number;
  voice: WhoseVoice;
  score: number | undefined;
  vouched: boolean;
}

/**
 * Follows one device's microphone and tells close speech from the rest, and once it knows the
 * user's voice, the user from everyone else. `onUtterance` gets each utterance once a pause, or
 * the microphone going quiet, ends it.
 */
export function createHearing(
  ears: Ears,
  onUtterance: (utterance: Utterance) => void,
  now: () => number = Date.now,
  options: HearingOptions = {},
): Hearing {
  const { voice, trace, onMaybeUser } = options;
  /** Recent pieces, for the room's quiet and how busy it was. */
  const room: Piece[] = [];
  /** The last `keptMs` of audio, each piece with when it came and whether it held speech. */
  const kept: { at: number; audio: Pcm16Mono16k; speech: boolean }[] = [];
  let before: Pcm16Mono16k[] = [];
  let beforeLength = 0;
  let utterance: Going | undefined;
  let busyBefore = false;
  let lastClose: number | undefined;
  let lastPieceEnd: number | undefined;
  /** When the user's voice, someone else's, and close speech in no telling voice were last heard. */
  let lastUser: number | undefined;
  let lastOther: number | undefined;
  let lastUntold: number | undefined;
  let lastEnded: Utterance | undefined;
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

  const knowsVoice = () => voice?.ready() === true;

  /**
   * Checks whose voice the latest speech of the utterance is in, if at least `newMs` more of it
   * was heard since the last check: each check takes a few tens of milliseconds.
   */
  const check = (going: Going, newMs: number) => {
    if (voice === undefined || !knowsVoice()) return;
    if (going.speechMs - going.checkedMs < Math.max(newMs, 1)) return;
    const window: Pcm16Mono16k[] = [];
    let ms = 0;
    let first = going.speech.length;
    while (first > 0 && ms < voiceWindowMs) {
      first -= 1;
      const piece = going.speech[first] as Pcm16Mono16k;
      window.unshift(piece);
      ms += (piece.length / sampleRate) * 1000;
    }
    if (ms < voiceMinMs) return;
    going.checkedMs = going.speechMs;
    let score: number;
    try {
      score = voice.score(window);
    } catch (error) {
      trace?.(`could not tell whose voice it was: ${errorMessage(error)}`);
      return;
    }
    going.score = Math.max(going.score ?? -1, score);
    const verdict = judgeVoice(score, ms, voice.threshold);
    const busyNow = busyBefore || busy();
    if (score >= maybeUserScore && busyNow) onMaybeUser?.();
    if (verdict === "user") {
      if (going.voice === "other" || (going.voice === "unknown" && busyNow)) {
        fromUser(going, going.speechAt[first] ?? 0);
      }
      going.voice = "user";
      lastUser = now();
    } else if (verdict === "other") {
      if (going.voice === "unknown") going.voice = "other";
      lastOther = now();
    }
  };

  /**
   * The user's voice came in a long stretch of someone else's or of music, which fills the
   * pauses that would end an utterance: the utterance starts again shortly before it, so what
   * the user says isn't thrown away with the rest for going on too long.
   */
  const fromUser = (going: Going, at: number) => {
    let from = at;
    let lead = 0;
    while (from > 0 && lead < userLeadMs) {
      from -= 1;
      lead += ((going.audio[from]?.length ?? 0) / sampleRate) * 1000;
    }
    if (from === 0) return;
    const pieceMs = (piece: Pcm16Mono16k) => (piece.length / sampleRate) * 1000;
    const dropped = going.audio.slice(0, from).reduce((sum, piece) => sum + pieceMs(piece), 0);
    const keep = going.speechAt.flatMap((index, i) => (index >= from ? [i] : []));
    going.audio = going.audio.slice(from);
    going.speech = keep.map((i) => going.speech[i] as Pcm16Mono16k);
    going.speechAt = keep.map((i) => (going.speechAt[i] ?? from) - from);
    going.ms -= dropped;
    going.speechMs = going.speech.reduce((sum, piece) => sum + pieceMs(piece), 0);
    going.checkedMs = going.speechMs;
    going.closeMs = Math.min(going.closeMs, going.ms);
    going.startedAt += dropped;
    trace?.(
      `heard your voice after ${Math.round(dropped / 1000)}s of other sound, and listens from there`,
    );
  };

  const learn = (heard: Utterance) => {
    if (voice === undefined) return;
    if (heard.busyRoom) {
      trace?.("didn't learn your voice: a TV or music was on");
      return;
    }
    // Learning takes the main thread for tens of milliseconds, a few hundred for long speech:
    // it waits until what was said is on its way to be answered.
    setTimeout(() => {
      try {
        const learned = voice.learn(heard.speech);
        trace?.(learned);
      } catch (error) {
        trace?.(`could not learn your voice: ${errorMessage(error)}`);
      }
    }, 0);
  };

  const end = () => {
    clearTimeout(silence);
    const ended = utterance;
    utterance = undefined;
    if (ended === undefined) return;
    check(ended, 0);
    const speechMs = ended.ms - ended.quietMs;
    let why: string | undefined;
    if (speechMs > maxUtteranceMs) {
      why = `it went on for ${Math.round(speechMs / 1000)}s without a pause, like TV or music`;
    } else if (ended.voice === "other") {
      why = `it wasn't your voice (${(ended.score ?? 0).toFixed(2)} alike)`;
    } else if (ended.voice === "unknown" && ended.closeMs < minCloseMs) {
      why = "it was quiet or far away, like another room, a TV or music";
    }
    const close = ended.closeMs >= minCloseMs && speechMs <= maxUtteranceMs;
    if (ended.voice === "unknown" && close && ended.lastClose !== undefined) {
      lastUntold = ended.lastClose;
    }
    const heard: Utterance = {
      startedAt: ended.startedAt,
      endedAt: now(),
      close,
      voice: ended.voice,
      ...defined({ voiceScore: ended.score }),
      mine: why === undefined,
      busyRoom: busyBefore,
      ...defined({ why }),
      audio: ended.audio,
      speech: ended.speech,
    };
    lastEnded = heard;
    if (ended.vouched) learn(heard);
    onUtterance(heard);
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
        utterance = {
          startedAt: at,
          audio: [...before],
          closeMs: 0,
          ms: 0,
          quietMs: 0,
          lastClose: undefined,
          speech: [],
          speechAt: [],
          speechMs: 0,
          checkedMs: 0,
          voice: "unknown",
          score: undefined,
          vouched: false,
        };
      }
      if (utterance !== undefined) {
        utterance.audio.push(audio);
        utterance.ms += ms;
        if (close) {
          utterance.closeMs += ms;
          utterance.lastClose = at;
        }
        if (heard.speech && heard.levelDb >= voicedMinDb) {
          utterance.speech.push(audio);
          utterance.speechAt.push(utterance.audio.length - 1);
          utterance.speechMs += ms;
          check(utterance, voiceEveryMs);
        }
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
      kept.push({ at, audio, speech: heard.speech });
      while ((kept[0]?.at ?? at) <= at - keptMs) kept.shift();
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
    audioSince(since) {
      const pieces = kept.filter((piece) => piece.at > since);
      let from = pieces.findIndex((piece) => piece.speech);
      if (from < 0) return [];
      let lead = 0;
      while (from > 0 && lead < beforeMs) {
        from -= 1;
        lead += ((pieces[from]?.audio.length ?? 0) / sampleRate) * 1000;
      }
      return pieces.slice(from).map((piece) => piece.audio);
    },
    lastCloseAt: () => lastClose,
    lastUserAt: () => lastUser,
    userSince(since) {
      if (!knowsVoice()) {
        return lastClose !== undefined && lastClose >= since
          ? { heard: true, why: "it was close to the device" }
          : { heard: false, why: farWhy };
      }
      if (utterance !== undefined) check(utterance, askedEveryMs);
      if (lastUser !== undefined && lastUser >= since) {
        return { heard: true, why: "it was in your voice" };
      }
      if (lastOther !== undefined && lastOther >= since) {
        return {
          heard: false,
          why: "it wasn't your voice, like a TV or someone else",
          other: true,
        };
      }
      // Too short to tell by the voice, e.g. "yes": close is as good as it gets.
      const untold =
        utterance?.voice === "unknown" && utterance.lastClose !== undefined
          ? utterance.lastClose
          : lastUntold;
      return untold !== undefined && untold >= since
        ? { heard: true, why: "it was close to the device" }
        : { heard: false, why: farWhy };
    },
    voiceNow() {
      if (utterance === undefined) return "unknown";
      check(utterance, askedEveryMs);
      return utterance.voice;
    },
    vouch() {
      if (utterance !== undefined) utterance.vouched = true;
      else if (lastEnded !== undefined && now() - lastEnded.endedAt <= vouchMs) learn(lastEnded);
    },
    learn,
  };
}
