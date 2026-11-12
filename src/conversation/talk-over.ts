import type { Hearing } from "../voice/attention.js";
import type { VoiceCheck } from "../voice/your-voice.js";
import { bargesIn, talkedWithin } from "./turn-rules.js";

// The user talking over Varys: the moment they do, Varys turns itself down, the way a person
// stops to listen, and talking on over Claude's answer stops it.

/** Close speech for this long over Varys turns it down at once, before anything is decided. */
const duckAfterMs = 250;
/**
 * It stays down this long after the user's last close speech, long enough for "stop" to be
 * understood and stop it; then it comes back up and goes on.
 */
const duckHoldMs = 1500;
/** Close speech this recent means the user is talking now: the microphone sends 100 ms pieces. */
const talkingNowMs = 250;

/** The user, as `hearing` hears them now, is talking: not just before, e.g. as Varys started. */
const talkingNow = (hearing: Hearing, now: number) =>
  talkedWithin(hearing.lastCloseAt(), now, talkingNowMs);

/**
 * The user is talking over Claude's answer enough to stop it now. Once Varys knows their voice,
 * only their voice does.
 */
export function bargesInNow(hearing: Hearing, voice: VoiceCheck | undefined, now: number): boolean {
  return bargesIn({
    closeSpeechMs: hearing.closeSpeechMs(),
    talkingNow: talkingNow(hearing, now),
    voiceKnown: voice?.ready() === true,
    voiceNow: () => hearing.voiceNow(),
  });
}

export interface DuckingParts {
  /** Plays Varys quieter on the device, or at full volume again. */
  duck: (deviceId: string, ducked: boolean) => void;
  isSpeaking: (deviceId: string) => boolean;
  now: () => number;
}

export interface Ducking {
  /** The microphone heard more on the device: turns Varys down, or back up, when it is time. */
  heard(deviceId: string, hearing: Hearing): void;
  /** The device went away: nothing is turned down there any more. */
  forget(deviceId: string): void;
}

/**
 * The moment the user talks over Varys it gets quieter, while what they said is worked out:
 * "stop" then stops it, "okay" lets it go on at full volume. A voice Varys can tell isn't the
 * user's doesn't turn it down.
 */
export function createDucking(parts: DuckingParts): Ducking {
  const { now } = parts;
  /**
   * Devices where Varys is turned down, each with the timer that checks whether to turn it back
   * up: the microphone may send nothing in a silence.
   */
  const ducked = new Map<string, ReturnType<typeof setTimeout> | undefined>();
  /** When Varys was first seen speaking on each device, in what it is saying now. */
  const speakingSince = new Map<string, number>();

  const unduck = (deviceId: string) => {
    if (!ducked.has(deviceId)) return;
    clearTimeout(ducked.get(deviceId));
    ducked.delete(deviceId);
    parts.duck(deviceId, false);
  };

  const heard = (deviceId: string, hearing: Hearing): void => {
    const speaking = parts.isSpeaking(deviceId);
    if (!speaking) speakingSince.delete(deviceId);
    else if (!speakingSince.has(deviceId)) speakingSince.set(deviceId, now());
    if (!ducked.has(deviceId)) {
      if (!speaking || hearing.closeSpeechMs() < duckAfterMs) return;
      // Not the chime, or the first sound of a reply the user is just finishing their words over.
      if (now() - (speakingSince.get(deviceId) ?? now()) < duckAfterMs) return;
      // Talking now, not just before Varys started, e.g. "Hey Varys" as the chime plays.
      if (!talkingNow(hearing, now())) return;
      if (hearing.voiceNow() === "other") return;
      parts.duck(deviceId, true);
    } else if (!speaking) {
      unduck(deviceId);
      return;
    }
    const left = duckHoldMs - (now() - (hearing.lastCloseAt() ?? now()));
    if (left <= 0) {
      unduck(deviceId);
      return;
    }
    clearTimeout(ducked.get(deviceId));
    const timer = setTimeout(() => heard(deviceId, hearing), left);
    timer.unref?.();
    ducked.set(deviceId, timer);
  };

  return {
    heard,
    forget(deviceId) {
      unduck(deviceId);
      speakingSince.delete(deviceId);
    },
  };
}
