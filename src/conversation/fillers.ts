import type { Speech, SpeechStart } from "../voice/speech.js";
import {
  isFiller,
  liveLateMs,
  liveReplyNow,
  overVoiceCloseMs,
  stopsLiveReply,
} from "./turn-rules.js";
import type { Turn } from "./turn-taker.js";

// What the live voice may say on its own: a short acknowledgement such as "On it." while Claude
// works on the answer, said in Varys's own voice once the user has stopped talking. Anything longer
// it says is dropped, because Claude gives every answer.

/**
 * The live voice's words come as it says them. Once they stop this long, what it said is
 * complete even without a full stop, e.g. "On it": no transcript event says the reply is done.
 */
const liveIdleMs = 700;
/** How often a reply held back is looked at again, while it waits for the user to stop. */
const recheckMs = 100;

export interface FillerParts {
  /** Starts saying something on the device, in Varys's one voice. */
  startSpeech: (options: SpeechStart) => Speech;
  /** The conversation is still open. */
  open: () => boolean;
  /** Varys is saying something on the device. */
  speaking: () => boolean;
  /** When the microphone last heard close speech, if anything hears it for that. */
  lastCloseAt: () => number | undefined;
  /** Something hears the microphone for close speech; without it, only the words tell. */
  canTell: () => boolean;
  /** The live voice's filler is being said, e.g. to time it and restart the quiet timer. */
  onLiveFiller: (speech: Speech) => void;
  /**
   * Plays the sound that tells the user Varys heard them, in place of the live voice's filler
   * words. Without it, the words are said.
   */
  heard?: () => void;
  /** In the log with transcripts shown, otherwise only in the trace, timed. */
  detail: (line: string) => void;
  log: (line: string) => void;
  now: () => number;
}

/** The live voice's reply, held back until Varys has taken the turn it is about. */
interface Waiting {
  text: string;
  since: number;
  lastAt: number;
  turn: Turn | undefined;
  timer?: NodeJS.Timeout;
}

/**
 * The short replies that only let the user know Varys heard them: the live voice's "On it." or
 * "Yes?", and Varys's own, such as a few words about what Claude is doing. One is enough for a
 * request, and none is said once Claude's answer is ready.
 */
export interface Fillers {
  /** When Varys last let the user know it heard them. */
  readonly ackedAt: number | undefined;
  /** Varys let the user know it heard them with its own words, e.g. "On it.". */
  acknowledged(speech: Speech): void;
  /**
   * Lets the user know Varys heard them with the sound for it, where there is one. False when
   * there is none: words are said then.
   */
  heardBySound(): boolean;
  /**
   * The live voice is kept quiet: Varys spoke after the user last did, so what the live voice
   * says now is let go, and it never says an answer again.
   */
  quiet(): boolean;
  /** The live voice said more, in reply to `turn`. */
  liveSaid(text: string, turn: Turn | undefined): void;
  /** Varys decided about a turn: the live voice's reply to it is said or let go now. */
  release(): void;
  /**
   * The user said more, `words` so far in their turn: the live voice may reply again, a reply
   * held back for them came too early, and "stop" stops its filler.
   */
  userSaid(words: string): void;
  /** Varys says something itself: the live voice keeps quiet until the user says something new. */
  hush(): void;
  /** Claude's answer is ready: a filler that hasn't started playing no longer fits before it. */
  answerReady(): void;
  /** The user talked over Varys: the live voice's filler stops, if it is playing. */
  stop(): void;
  /** The conversation is over. */
  close(): void;
}

/**
 * The live voice listens, and Claude gives every answer, so the live voice may only
 * acknowledge. Its reply waits here until Varys has taken the turn it is about and the user has
 * stopped talking: it can reply to a pause in the middle of a thought. Then it is said, in
 * Varys's one voice, if it is a filler; anything else it says is let go.
 */
export function createFillers(parts: FillerParts): Fillers {
  const { now, detail } = parts;
  let ackedAt: number | undefined;
  /** The last filler, dropped if Claude's answer is ready before it plays. */
  let filler: Speech | undefined;
  /** The live voice's filler still playing, which the user can talk over to stop. */
  let playing: Speech | undefined;
  let waiting: Waiting | undefined;
  /** Varys spoke after the user last did: the live voice keeps quiet until the user speaks. */
  let hushed = false;
  /** The live voice was heard talking while hushed, once per hush, for the trace. */
  let hushNoted = false;

  /**
   * Lets go of the live voice's reply before it was said. Unsaid, it answered nothing: what the
   * user says next still belongs to their turn.
   */
  const drop = (why: string) => {
    const dropped = waiting;
    if (dropped === undefined) return;
    clearTimeout(dropped.timer);
    waiting = undefined;
    detail(`dropped the live voice's "${dropped.text.trim()}": ${why}`);
    const { turn } = dropped;
    if (
      turn !== undefined &&
      turn.fate === undefined &&
      turn.reply.trim() === dropped.text.trim()
    ) {
      turn.reply = "";
    }
  };

  /** Says the live voice's filler for a turn Varys took. */
  const say = (text: string, turn: Turn | undefined) => {
    // Its words come at the pace it speaks, so a lead-in said alone would leave a gap.
    const words = parts.startSpeech({ idleMs: liveIdleMs, leadIn: false, lateAfterMs: liveLateMs });
    playing = words;
    filler = words;
    ackedAt = now();
    if (turn !== undefined) turn.acked = true;
    void words.done.then(() => {
      if (playing === words) playing = undefined;
    });
    words.end(text.trim());
    parts.onLiveFiller(words);
  };

  /**
   * Says the live voice's reply once Varys has taken the turn it is about and the user has
   * stopped talking, if it is only a filler; lets it go otherwise, since Claude answers.
   */
  const release = () => {
    const reply = waiting;
    if (reply === undefined || !parts.open()) return;
    clearTimeout(reply.timer);
    const { turn } = reply;
    const when = liveReplyNow({
      text: reply.text,
      turn: turn === undefined ? "none" : (turn.fate ?? "open"),
      complete: /[.!?…]$/.test(reply.text.trim()) || now() - reply.lastAt >= liveIdleMs,
      acked: turn?.acked === true || (ackedAt ?? -1) >= (turn?.startedAt ?? 0),
      lastCloseAt: parts.lastCloseAt(),
      now: now(),
      since: reply.since,
    });
    if (when.say) {
      waiting = undefined;
      if (parts.heard !== undefined) {
        // A sound says it, without the words.
        parts.heard();
        ackedAt = now();
        if (turn !== undefined) turn.acked = true;
        detail(`played the heard sound for the live voice's "${reply.text.trim()}"`);
        return;
      }
      say(reply.text, turn);
    } else if (when.wait) {
      reply.timer = setTimeout(release, recheckMs);
      reply.timer.unref?.();
    } else {
      drop(when.why);
    }
  };

  return {
    get ackedAt() {
      return ackedAt;
    },
    acknowledged(speech) {
      ackedAt = now();
      filler = speech;
    },
    heardBySound() {
      if (parts.heard === undefined) return false;
      parts.heard();
      ackedAt = now();
      return true;
    },
    quiet() {
      if (hushed && !hushNoted) {
        hushNoted = true;
        detail("the live voice started talking on its own, kept it quiet");
      }
      return hushed;
    },
    liveSaid(text, turn) {
      if (waiting !== undefined) {
        waiting.text += text;
        waiting.lastAt = now();
      } else {
        waiting = { text, since: now(), lastAt: now(), turn };
        release();
      }
    },
    release,
    userSaid(words) {
      hushed = false;
      // The user went on: the reply held back for them to stop came too early.
      drop("the user went on talking");
      // "Stop" during the live voice's filler: what it already wrote would still be said, so
      // Varys stops saying it. An acknowledgement such as "okay" lets it go on, and so does
      // sound from across the room.
      if (playing === undefined || playing.stopped || !parts.speaking()) return;
      if (!stopsLiveReply(words)) return;
      const lastClose = parts.lastCloseAt();
      if (parts.canTell() && (lastClose === undefined || now() - lastClose > overVoiceCloseMs)) {
        return;
      }
      playing.stop();
      playing = undefined;
      parts.log("the user talked over Varys, so it stopped talking");
    },
    hush() {
      hushed = true;
      hushNoted = false;
      drop("Varys is saying something else");
    },
    answerReady() {
      if (waiting !== undefined && isFiller(waiting.text)) drop("the agent's answer is ready");
      const unsaid = filler;
      filler = undefined;
      if (unsaid === undefined || unsaid.stopped || unsaid.marks().audio !== undefined) return;
      unsaid.stop();
      detail(`dropped "${unsaid.said().trim() || "the reply"}": the agent's answer is ready`);
    },
    stop() {
      playing?.stop();
    },
    close() {
      clearTimeout(waiting?.timer);
      waiting = undefined;
    },
  };
}
