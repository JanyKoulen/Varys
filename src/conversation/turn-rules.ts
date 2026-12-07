import { parseApproval } from "../chats/approve.js";
import type { HeardUser, Utterance, WhoseVoice } from "../voice/hearing.js";
import { onlyListens, promisesWork } from "../voice/live-conversation/promises.js";
import {
  acknowledges,
  changesMind,
  endsLikeSentence,
  saysDone,
  saysHold,
  saysOnlyFillers,
  saysStop,
} from "../voice/phrases.js";
import { callsVarys, correctsVarys, forVarys, namesVarys, saysGoodbye } from "./attention.js";

// The decisions a conversation turns on, each a small function of what Varys knows at that
// moment: whether what was said is meant for Varys, whether the user's turn is over, and
// whether Varys should speak now. They keep no state and start no timers; the conversation
// (conversation.ts) keeps those and asks these.

/**
 * The user's words have all come in once none came for this long. They come from the live
 * voice a moment after they were said, sometimes in bursts.
 */
export const wordsSettleMs = 500;
/**
 * The live voice hands the words on as soon as it thinks the user is done, and their last words
 * can still be on their way: a handed-on turn waits this long after its last words, which costs
 * nothing once they have stopped coming.
 */
export const handOffSettleMs = 200;
/** Close speech heard this recently: the user is in the middle of saying something. */
export const midSpeechMs = 600;
/**
 * The live voice handed the words on, so it thinks the user is done; Varys passes them on once
 * the microphone agrees: no close speech for this long. The live voice hands on as soon as
 * 0.6 s after the user stops, so this is what keeps a breath between two sentences of one
 * thought (0.9 s on a real one) from cutting it in two. While the user still talks, the
 * hand-off waits and the words go on growing.
 */
export const handOffQuietMs = 1000;
/**
 * Without a hand-off, Varys decides the user is done itself once the microphone has heard no
 * close speech for this long after words that end like a sentence: long enough for a breath,
 * short enough not to keep the user waiting when the live voice stays silent.
 */
const endOfTurnMs = 1500;
/**
 * After words that don't end like a sentence, "check the build and", the user is more likely
 * pausing to think: Varys waits this long for more.
 */
const midThoughtMs = 2500;
/**
 * Where nothing hears the microphone for close speech, only the words tell: a turn without a
 * hand-off is over once no words came for this long.
 */
const wordsOnlyEndMs = 2500;
/**
 * The turn model (voice/turn-model.ts) heard more coming, "talk to me through the…": Varys waits
 * this long for it, as Pipecat does after its model says the same.
 */
const unfinishedQuietMs = 3000;
/** How much longer Varys waits for the microphone to go quiet, at most, e.g. with a TV close by. */
export const userDoneMaxMs = 4000;
/**
 * A filler such as "On it." waits until the microphone has heard no close speech for this long:
 * it says nothing, so it is only worth saying once the user has clearly stopped, not in a pause
 * to think.
 */
export const fillerQuietMs = 1200;
/**
 * A filler from the live voice, e.g. "Okay, checking that.", is dropped if it would wait longer
 * than this: by then it no longer fits.
 */
export const liveLateMs = 3000;
/** "Yeah" this soon after Claude's answer is the user acknowledging it, not a new request. */
export const acknowledgeMs = 30_000;
/** A hand-off of the same words this soon after Varys passed them on is the live voice, late. */
const lateHandOffMs = 8000;
/** Said while Claude works, this many words or fewer join the request instead of a new turn. */
const extraWords = 4;
/** Bits said meanwhile are passed on once Claude is done only if they add up to this many words. */
const extraMinWords = 2;
/**
 * Close speech for this long over Claude's answer stops it at once. Anything shorter is
 * checked once said: "stop" stops it, "okay, great" lets it go on.
 */
const bargeInMs = 1000;
/**
 * Over the live voice's own reply, the user's words stop it only if the microphone heard them
 * close by this recently; older, they were sound from across the room.
 */
export const overVoiceCloseMs = 4000;

function wordCount(text: string): number {
  return text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

/** Words without case or punctuation, to tell the same words handed on twice. */
function plain(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** A reply that says nothing yet: "On it.", "Checking that…", "Mhm." */
export function isFiller(reply: string): boolean {
  return promisesWork(reply) || onlyListens(reply);
}

/** Nothing in it for the agent to act on, though the user said it: "Um.", "Okay, cool." */
export function saysNothing(words: string): boolean {
  return (
    wordCount(words) === 0 || saysOnlyFillers(words) || acknowledges(words) || onlyListens(words)
  );
}

/** Close speech heard this recently: the user may not be done. */
export function talkedWithin(lastCloseAt: number | undefined, now: number, ms: number): boolean {
  return lastCloseAt !== undefined && now - lastCloseAt < ms;
}

// Is the turn over?

/** What Varys knows, at a moment, about the user's turn and the microphone. */
export interface TurnTiming {
  now: number;
  /** What the user said so far. */
  text: string;
  /** When the turn's last words came in. */
  lastWordsAt: number;
  /** When the microphone last heard close speech. */
  lastCloseAt: number | undefined;
  /** Something hears the microphone for close speech; without it, only the words tell. */
  canTell: boolean;
  /** The live voice handed the turn on: it thinks the user is done. */
  handedOn: boolean;
  /**
   * What the turn model heard in the user's pause: done, or more coming. Undefined until it has
   * heard this pause, or where it can't run. Only "more coming" changes anything for now: it
   * keeps Varys from cutting the user off, and done keeps the usual wait.
   */
  finished?: boolean;
}

/**
 * Varys decides when the user's turn is over, not the live voice: once their words have come
 * in and the microphone has heard them stop, for a short while after a hand-off, a longer one
 * without, and longer still after words that stop mid-sentence. Where the turn model heard the
 * user sound like more is coming, it waits three seconds, whatever the words. A hand-off while
 * the user still talks waits, so a sentence isn't cut in two.
 */
export function turnOver(turn: TurnTiming): boolean {
  const settledAt = turn.lastWordsAt + (turn.handedOn ? handOffSettleMs : wordsSettleMs);
  if (turn.now < settledAt) return false;
  if (!turn.canTell) {
    return turn.handedOn || turn.now - turn.lastWordsAt >= wordsOnlyEndMs;
  }
  const quiet =
    turn.finished === false
      ? unfinishedQuietMs
      : turn.handedOn
        ? handOffQuietMs
        : endsLikeSentence(turn.text)
          ? endOfTurnMs
          : midThoughtMs;
  return !talkedWithin(turn.lastCloseAt, turn.now, quiet) || turn.now - settledAt >= userDoneMaxMs;
}

// Is it meant for Varys?

/** What Varys does with the user's turn once it is over. */
export type TurnDecision =
  | { act: "take"; why: string }
  | { act: "let go"; why: string }
  | { act: "answer" }
  | { act: "listen" }
  | { act: "stop" }
  | { act: "hold" }
  | { act: "end watch" }
  | { act: "note" }
  | { act: "confirm" }
  | { act: "goodbye" };

/** What Varys knows about a turn and the conversation once the turn is over. */
export interface TurnSituation extends UnansweredSituation {
  /** Claude is working on a request. */
  working: boolean;
  /**
   * Varys is saying something on the device, has Claude's answer to say, or was cut off by
   * the user a moment ago: "stop" and "wait" are about that.
   */
  talking: boolean;
  /** Varys is watching the user for an agent, e.g. a set of push-ups. */
  watching: boolean;
  /** Varys asked "Was that for me?" and waits for the answer. */
  confirming: boolean;
}

/**
 * Whether words that steer Varys itself, "stop", "wait" or "I'm done", count as the user's.
 * They do unless they were clearly in someone else's voice: a word that short is too short to
 * tell a voice by, the user may say it from across the room or out of breath, and missing it
 * leaves Varys talking over them, while a TV saying "stop" only makes Varys stop.
 */
function steersVarys(user: HeardUser): boolean {
  return user.heard || user.other !== true;
}

/**
 * What happens to the user's turn once it is over:
 * - take: Varys passes the words on; the live voice may have handed them on, or said "On it."
 * - let go: they weren't for Varys, or there was nothing in them; Varys stays quiet.
 * - answer: an agent asked the user something, and this is the answer, which goes to that
 *   agent alone; the live voice may say "Okay."
 * - listen: only Varys's name, to get its ear; nothing to pass on, but the live voice may say
 *   "Yes?".
 * - stop: "stop" while Claude works or Varys talks: the work stops, and what Varys says.
 * - hold: "wait" while Claude works or Varys talks: it stops talking and listens.
 * - end watch: "I'm done", "how was it?" or words to Varys by name while Varys watches the user:
 *   the watch ends now, and the words go on to Claude, which answers with what was seen.
 * - note: anything else the user says while Varys watches them goes with what it sees, as
 *   "these are this week's invoices" while they show it a task.
 * - confirm: the answer to "Was that for me?".
 * - goodbye: the user said they are done talking; Varys says goodbye and the conversation
 *   closes.
 * A hand-off or "On it." from the live voice counts as its word that the words were a request,
 * so only whether the user said them is checked; otherwise Varys decides from the words.
 */
export function decideTurn(
  turn: { text: string; handedOn: boolean; reply: string },
  situation: TurnSituation,
): TurnDecision {
  const words = turn.text.trim();
  if (situation.asking) return { act: "answer" };
  // Telling a voice runs a model: asked once, and only when it matters.
  let heard: HeardUser | undefined;
  const user = () => {
    heard ??= situation.user();
    return heard;
  };
  if (!situation.confirming && callsVarys(words)) return { act: "listen" };
  // Words that steer Varys come first: "I'm done" while it watches isn't a goodbye, and
  // "Varys, do this every Monday" is for after the watch.
  if (situation.watching && (saysDone(words) || namesVarys(words))) {
    return steersVarys(user()) ? { act: "end watch" } : { act: "let go", why: user().why };
  }
  if ((situation.working || situation.talking) && saysHold(words)) {
    if (!steersVarys(user())) return { act: "let go", why: user().why };
    return saysStop(words) ? { act: "stop" } : { act: "hold" };
  }
  // The rest of what they say while Varys watches them goes with what it sees: the watch holds
  // Claude's turn, so Claude couldn't read it any sooner, and the moment it was said is kept.
  if (situation.watching) {
    return user().heard ? { act: "note" } : { act: "let go", why: user().why };
  }
  if (!situation.confirming && saysGoodbye(words)) {
    return user().heard ? { act: "goodbye" } : { act: "let go", why: user().why };
  }
  if (turn.handedOn || promisesWork(turn.reply)) {
    if (!user().heard) return { act: "let go", why: user().why };
    return {
      act: "take",
      why: turn.handedOn ? "the live voice handed it on" : "the live voice said it is on it",
    };
  }
  if (situation.confirming && parseApproval(words) !== "unclear") return { act: "confirm" };
  const verdict = takeUnanswered(words, { ...situation, user });
  return verdict.take ? { act: "take", why: verdict.why } : { act: "let go", why: verdict.why };
}

/** What Varys knows about words the live voice left unanswered, inside a conversation. */
export interface UnansweredSituation {
  /** An agent is waiting for the user's answer, which goes to that agent alone. */
  asking: boolean;
  /**
   * Whether the user said them: in their voice, or close to the device. Asked only when it
   * matters, since telling a voice runs a model.
   */
  user: () => HeardUser;
  /** Claude's last answer ended in a question. */
  claudeAsked: boolean;
  /** Varys answered moments ago. */
  answeredJustNow: boolean;
  /** Varys already knows the user said them: they opened the conversation. */
  vouched: boolean;
  /** The microphone can tell the user from music or a TV here. */
  canTell: boolean;
}

export type Verdict = { take: true; why: string } | { take: false; why: string };

/**
 * Whether Varys passes on words the live voice neither answered nor handed on. In an open
 * conversation, the user's own speech, close to the device or in their voice, is meant for
 * Varys and goes on to the agent, which stays silent about what wasn't; no word list decides.
 * Where nothing tells the user from music or a TV, only what sounds like a request goes on.
 */
export function takeUnanswered(words: string, situation: UnansweredSituation): Verdict {
  if (situation.asking) {
    return { take: false, why: "it was the answer to a question, and went to whoever asked" };
  }
  const user = situation.user();
  if (!user.heard) return { take: false, why: user.why };
  // "Yes, do it" to Claude's "Should I send it?": the live voice lets a bare answer pass.
  if (situation.claudeAsked && parseApproval(words) !== "unclear") {
    return { take: true, why: "it answers Claude's question" };
  }
  // "It's actually the 18 Pro" just after Varys answered puts that answer right.
  if (situation.answeredJustNow && correctsVarys(words)) {
    return { take: true, why: "it corrects what Varys said" };
  }
  if (namesVarys(words)) return { take: true, why: "it was said to Varys by name" };
  if (saysNothing(words)) return { take: false, why: "there was nothing in it to act on" };
  if (!situation.vouched && !situation.canTell) {
    if (forVarys(words, { busyRoom: false, recentlyTalked: false }).verdict === "no") {
      return { take: false, why: "it didn't sound like a question or a request" };
    }
    return { take: true, why: "it sounded like a request, in the conversation" };
  }
  const where =
    user.why === "it was in your voice" ? "it was in your voice" : "it was said close by";
  return { take: true, why: `${where}, in the conversation` };
}

/**
 * The live voice handed on words Varys already passed on itself a moment ago: it is late, and
 * passing them on again would start the request twice.
 */
export function handedOnLate(
  rescued: { words: string; at: number } | undefined,
  words: string,
  now: number,
): boolean {
  return (
    rescued !== undefined &&
    now - rescued.at < lateHandOffMs &&
    plain(rescued.words).includes(plain(words))
  );
}

/** What the user said while Claude works or just after its answer, besides a new request. */
export interface BusySituation {
  /** Claude is working on a request, or saying its answer. */
  working: boolean;
  /** Varys finished saying something this recently, in milliseconds; undefined if never. */
  sinceSaid: number | undefined;
  /** Claude asked the user something, so "yes" or "okay" answers it. */
  asked: boolean;
  /** Claude is still working, not only saying its answer. */
  running: boolean;
}

/**
 * - acknowledgement: "yeah" or "mm" while Claude works or just after it answered; Varys stays
 *   quiet about it.
 * - replace: the user changed their mind while Claude works, "actually, don't open a PR, just
 *   push the branch": the running request stops before it does what they took back, and the
 *   new one starts.
 * - addition: Claude is still working, so the words join that request instead of a second run
 *   piling on; a short bit is kept until it is done if it can't join now.
 * - request: something new for Claude.
 */
export function whileBusy(
  words: string,
  situation: BusySituation,
): "acknowledgement" | "replace" | "addition" | "request" {
  const recent = situation.sinceSaid !== undefined && situation.sinceSaid < acknowledgeMs;
  if ((situation.working || recent) && !situation.asked && acknowledges(words)) {
    return "acknowledgement";
  }
  if (!situation.running) return "request";
  return changesMind(words) ? "replace" : "addition";
}

/** A bit said while Claude works that is short enough to wait for it, e.g. "it's called…". */
export function shortAddition(words: string): boolean {
  return wordCount(words) <= extraWords;
}

/** What was added while Claude worked is worth passing on once it is done. */
export function enoughToAdd(words: string): boolean {
  return wordCount(words) >= extraMinWords;
}

// Should Varys speak now?

/** Where the user's turn that the live voice replies to stands. */
export type ReplyTurn = "open" | "taken" | "let go" | "none";

/**
 * Whether to say the live voice's reply now, wait, or let it go. Claude gives every answer, so
 * the live voice may only acknowledge: a filler such as "On it." or "Mhm.", once its words are
 * complete, for a turn Varys passed on, once per request, and only once the user has clearly
 * stopped. Anything else it says is let go: the answer comes from Claude.
 */
export function liveReplyNow(reply: {
  text: string;
  /** Where the turn it replies to stands; "none" when it replies to no turn of the user's. */
  turn: ReplyTurn;
  /** Its words are complete: a sentence ended, or none came for a while. */
  complete: boolean;
  /** Something already let the user know Varys heard this request. */
  acked: boolean;
  lastCloseAt: number | undefined;
  now: number;
  /** When it started waiting. */
  since: number;
}): { say: true } | { say: false; wait: true } | { say: false; wait: false; why: string } {
  const late = reply.now - reply.since >= liveLateMs;
  const wait = { say: false, wait: true } as const;
  const drop = (why: string) => ({ say: false, wait: false, why }) as const;
  if (reply.turn === "none") return drop("it replied to nothing the user said");
  if (reply.turn === "let go") return drop("it replied to words Varys let go");
  if (!reply.complete) return late ? drop("it would come too late") : wait;
  if (!isFiller(reply.text)) return drop("Claude gives the answer");
  if (reply.acked) return drop("Varys already let the user know it heard them");
  if (reply.turn === "open") return late ? drop("it would come too late") : wait;
  if (!talkedWithin(reply.lastCloseAt, reply.now, fillerQuietMs)) return { say: true };
  return late ? drop("the user didn't stop talking") : wait;
}

/**
 * Whether Claude's answer, ready to be said, starts now: not while the user is in the middle of
 * saying something, as a person would wait for them to finish. After `userDoneMaxMs` it starts
 * anyway, e.g. with a TV close by; talking over it still stops it.
 */
export function answerNow(situation: {
  /** The user is on a turn Varys hasn't decided about yet. */
  userTurnOpen: boolean;
  lastCloseAt: number | undefined;
  now: number;
  /** When the answer was ready. */
  since: number;
}): boolean {
  if (situation.now - situation.since >= userDoneMaxMs) return true;
  return (
    !situation.userTurnOpen && !talkedWithin(situation.lastCloseAt, situation.now, midSpeechMs)
  );
}

/**
 * Words said over the live voice's own reply that stop it: "stop" or "wait", or three words or
 * more that aren't only an acknowledgement such as "okay, great".
 */
export function stopsLiveReply(words: string): boolean {
  return saysHold(words) || (wordCount(words) >= 3 && !acknowledges(words));
}

/** Longer than this, speech over Varys is more than "stop" or "wait". */
const commandMaxMs = 3000;

/**
 * Speech over Claude's answer that wasn't close or in the user's voice, but may still be the
 * user saying "stop" from across the room: short, and not clearly in someone else's voice.
 */
export function mayCommand(utterance: Pick<Utterance, "voice" | "startedAt" | "endedAt">): boolean {
  return utterance.voice !== "other" && utterance.endedAt - utterance.startedAt <= commandMaxMs;
}

/** Words heard while Varys talks that are what it is saying: its own voice, heard back. */
export function echoes(words: string, saying: string): boolean {
  const heard = plain(words);
  return heard !== "" && plain(saying).includes(heard);
}

/**
 * A few words said over Claude's answer stop it, "stop", "wait" or a question, unless they only
 * acknowledge it, as "okay, great" does.
 */
export function stopsAnswer(words: string): boolean {
  return !acknowledges(words);
}

/**
 * Close speech over Claude's answer stops it at once once it lasts `bargeInMs`, while the user
 * is talking: not in the quiet just after the words that asked for the answer. Once Varys knows
 * the user's voice, only their voice does. `voiceNow` is asked only then, since telling a voice
 * runs a model.
 */
export function bargesIn(situation: {
  closeSpeechMs: number;
  /** The microphone hears close speech now. */
  talkingNow: boolean;
  voiceKnown: boolean;
  voiceNow: () => WhoseVoice;
}): boolean {
  if (situation.closeSpeechMs < bargeInMs || !situation.talkingNow) return false;
  return situation.voiceKnown ? situation.voiceNow() === "user" : true;
}
