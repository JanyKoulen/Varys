import type { Pcm16Mono16k } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { joinPcm16 } from "../voice/audio.js";
import type { Utterance } from "../voice/hearing.js";
import { saysHold } from "../voice/phrases.js";
import { type AttentionContext, forVarys, mayBeForVarys, namesVarys } from "./attention.js";
import { echoes, mayCommand } from "./turn-rules.js";

/** Speech heard this soon after a conversation closed is likely more of it. */
const afterConversationMs = 120_000;
/**
 * A question heard this soon after Varys said something is likely about it. Alexa listens 5 s
 * for a follow-up and Google about 8 s; on the Mac the user asked about the greeting 8 s after
 * it. Longer, it catches more of what the user says to others in the room.
 */
const afterSpeakingMs = 20_000;
/** "Stop" while Varys talks is for it, so nothing else about the room matters. */
const quietRoom: AttentionContext = { busyRoom: false, recentlyTalked: false };
/** Far sound outside a conversation is traced at most this often per device, in one line. */
const farTraceMs = 60_000;

/** Speech heard without the wake word that opens a conversation. */
export interface Noticed {
  words: string;
  audio: Pcm16Mono16k[];
  /** Varys can't tell whether it was meant for it, so it asks "Was that for me?" first. */
  confirm: boolean;
}

export interface NoticeParts {
  /** Turns speech into words; without it, Varys can't tell what was said. */
  transcribe?: (audio: Pcm16Mono16k) => Promise<string>;
  /**
   * Hears speech on this computer first, so only speech that may be for Varys, or "stop" while
   * it talks, goes on to `transcribe`, which may be in the cloud. Left out when `transcribe`
   * runs on this computer itself.
   */
  hearHere?: (audio: Pcm16Mono16k) => Promise<string>;
  /** Varys is talking or listening for an answer on the device, so speech there isn't for it. */
  busy: (deviceId: string) => boolean;
  /** Varys is saying something on the device: "stop" or "wait" there stops it. */
  speaking?: (deviceId: string) => boolean;
  /** When Varys last finished saying something on the device, heard by the user. */
  saidAt?: (deviceId: string) => number | undefined;
  stopSpeaking?: (deviceId: string) => void;
  /** What Varys is saying on the device, so its own voice heard back doesn't stop it. */
  saying?: (deviceId: string) => string;
  /** A conversation can open on the device: none is open, and it is still connected. */
  canOpen: (deviceId: string) => boolean;
  /** Opens a conversation about what was heard. */
  open: (deviceId: string, noticed: Noticed) => void;
  /** Varys learns the user's voice from speech known to be theirs. */
  learn: (deviceId: string, utterance: Utterance) => void;
  nameOf: (deviceId: string) => string;
  /** In the log with transcripts shown, otherwise only in the trace. */
  detail: (line: string) => void;
  /** Told when Varys heard the user's speech and decided it wasn't for it, with why. */
  stayedQuiet?: (deviceId: string, why: string) => void;
  trace?: (line: string) => void;
  now: () => number;
}

export interface Noticing {
  /** Speech heard on the device while no conversation is open there. */
  notice(deviceId: string, utterance: Utterance): Promise<void>;
  /** A conversation on the device just closed: speech soon after is likely more of it. */
  closed(deviceId: string): void;
}

/**
 * Speech heard outside a conversation, without the wake word. Close, clear speech is turned
 * into words, and Varys opens a conversation for what was meant for it, asks when it can't
 * tell, and traces why it stayed quiet otherwise. Far sound is traced in one line now and then.
 */
export function createNoticing(parts: NoticeParts): Noticing {
  const { now } = parts;
  /** Devices whose speech is being checked, one utterance at a time. */
  const checking = new Set<string>();
  const closedAt = new Map<string, number>();
  const far = new Map<string, { count: number; tracedAt: number }>();

  /** Far sound: traced in one line now and then, with how often it came since. */
  const traceFar = (deviceId: string, utterance: Utterance) => {
    const seen = far.get(deviceId) ?? { count: 0, tracedAt: 0 };
    seen.count += 1;
    far.set(deviceId, seen);
    if (now() - seen.tracedAt < farTraceMs) return;
    const more = seen.count > 1 ? ` (${seen.count} times since the last note)` : "";
    parts.trace?.(`stayed quiet about sound on ${parts.nameOf(deviceId)}: ${utterance.why}${more}`);
    far.set(deviceId, { count: 0, tracedAt: now() });
  };

  /**
   * "Stop" or "wait" while Varys says something with no conversation open, e.g. a chat's news:
   * it stops. Said from across the room counts too, unless clearly in someone else's voice.
   */
  async function stops(deviceId: string, utterance: Utterance): Promise<boolean> {
    const { transcribe, stopSpeaking } = parts;
    if (transcribe === undefined || stopSpeaking === undefined) return false;
    if (parts.speaking?.(deviceId) !== true || checking.has(deviceId)) return false;
    if (!utterance.mine && !mayCommand(utterance)) return false;
    checking.add(deviceId);
    const audio = joinPcm16(utterance.audio);
    let words: string;
    try {
      const here = parts.hearHere === undefined ? undefined : (await parts.hearHere(audio)).trim();
      // "Stop" heard on this computer stops at once. A word or two, which it often mishears
      // ("Stob"), or the name in front ("Very stop"), are made sure of with the transcription.
      const unsure =
        here === undefined ||
        (!saysHold(here) && (mayBeForVarys(here, quietRoom) || here.split(/\s+/).length <= 2));
      words = unsure ? (await transcribe(audio)).trim() : here;
    } catch {
      return false;
    } finally {
      checking.delete(deviceId);
    }
    if (!saysHold(words) || echoes(words, parts.saying?.(deviceId) ?? "")) return false;
    stopSpeaking(deviceId);
    parts.detail(`stopped talking on ${parts.nameOf(deviceId)}: the user said "${words}"`);
    return true;
  }

  async function notice(deviceId: string, utterance: Utterance): Promise<void> {
    if (await stops(deviceId, utterance)) return;
    if (!utterance.mine) {
      traceFar(deviceId, utterance);
      return;
    }
    const name = parts.nameOf(deviceId);
    const stayQuiet = (why: string, words?: string) =>
      parts.detail(
        words === undefined
          ? `stayed quiet about speech on ${name}: ${why}`
          : `stayed quiet about "${words}" on ${name}: ${why}`,
      );
    if (parts.busy(deviceId)) {
      stayQuiet("Varys was talking or listening for an answer there");
      return;
    }
    if (parts.transcribe === undefined) {
      stayQuiet("there is no speech-to-text to tell what was said");
      return;
    }
    if (checking.has(deviceId)) {
      stayQuiet("Varys was still checking what was said just before");
      return;
    }
    const ended = closedAt.get(deviceId);
    const said = parts.saidAt?.(deviceId);
    const context: AttentionContext = {
      // In the user's own voice, it isn't the TV that was on.
      busyRoom: utterance.busyRoom && utterance.voice !== "user",
      recentlyTalked: ended !== undefined && now() - ended < afterConversationMs,
      justSpoke: said !== undefined && now() - said < afterSpeakingMs,
      yourVoice: utterance.voice === "user",
    };
    checking.add(deviceId);
    const audio = joinPcm16(utterance.audio);
    let words: string;
    try {
      if (parts.hearHere !== undefined) {
        let heard: string;
        try {
          heard = (await parts.hearHere(audio)).trim();
        } catch (error) {
          stayQuiet(`it could not be heard on this computer: ${errorMessage(error)}`);
          return;
        }
        // Speech that can't be for Varys never leaves this computer.
        if (!mayBeForVarys(heard, context)) {
          stayQuiet("it didn't sound meant for Varys, heard on this computer", heard);
          parts.stayedQuiet?.(deviceId, "it didn't sound meant for Varys");
          return;
        }
      }
      words = (await parts.transcribe(audio)).trim();
    } catch (error) {
      stayQuiet(`it could not be turned into words: ${errorMessage(error)}`);
      return;
    } finally {
      checking.delete(deviceId);
    }
    // "Hey Varys" opened one meanwhile, or the device went away.
    if (!parts.canOpen(deviceId)) return;
    const decided = forVarys(words, context);
    // Called by name, it was the user: Varys learns their voice from it.
    if (namesVarys(words)) parts.learn(deviceId, utterance);
    if (decided.verdict === "no") {
      stayQuiet(decided.reason, words);
      parts.stayedQuiet?.(deviceId, decided.reason);
      return;
    }
    parts.detail(`heard "${words}" on ${name} without the wake word: ${decided.reason}`);
    parts.open(deviceId, {
      words,
      audio: utterance.audio,
      confirm: decided.verdict === "unsure",
    });
  }

  return {
    notice,
    closed(deviceId) {
      closedAt.set(deviceId, now());
    },
  };
}
