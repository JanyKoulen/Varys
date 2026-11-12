import type { HeardUser, Voice } from "../voice/attention.js";
import { onlyListens, promisesWork } from "../voice/live-conversation/promises.js";
import { remainder } from "../voice/speech.js";
import { parseApproval } from "./approve.js";
import { callsVarys, correctsVarys, forVarys, namesVarys, saysGoodbye } from "./attention.js";
import { stopTask } from "./conversation-router.js";

// The decisions a conversation turns on, each a small function of what Varys knows at that
// moment: whether what was said is meant for Varys, whether the user's turn is over, and
// whether Varys should speak now. They keep no state and start no timers; the conversation
// (live-voice.ts) keeps those and asks these.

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
export const endOfTurnMs = 1500;
/**
 * After words that don't end like a sentence, "check the build and", the user is more likely
 * pausing to think: Varys waits this long for more.
 */
export const midThoughtMs = 2500;
/**
 * Where nothing hears the microphone for close speech, only the words tell: a turn without a
 * hand-off is over once no words came for this long.
 */
export const wordsOnlyEndMs = 2500;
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
export const lateHandOffMs = 8000;
/** Said while Claude works, this many words or fewer join the request instead of a new turn. */
export const extraWords = 4;
/** Bits said meanwhile are passed on once Claude is done only if they add up to this many words. */
export const extraMinWords = 2;
/**
 * Close speech for this long over Claude's answer stops it at once. Anything shorter is
 * checked once said: "stop" stops it, "okay, great" lets it go on.
 */
export const bargeInMs = 1000;
/**
 * Over the live voice's own reply, the user's words stop it only if the microphone heard them
 * close by this recently; older, they were sound from across the room.
 */
export const overVoiceCloseMs = 4000;

/** Short words said over Varys that stop it. */
export const stopWords =
  /^(?:(?:no|oh|okay|ok|hey|varys)\W+)*(stop|wait|hold on|pause|enough|cancel|quiet|be quiet|shut up|shush|sorry)\b/i;

/** "Actually, don't…", "no, instead…", "wait, cancel that…". */
const takeBack = String.raw`(?:actually|no|wait)\W+(?:(?:no|wait)\W+)*(?:don'?t|do not|instead|forget|scratch|cancel|stop|never ?mind)\b`;
/** "Instead…", "forget that…", "scratch that…", "never mind…", "change of plan…". */
const redirect =
  "instead|forget (?:that|it|about (?:that|it))|scratch that|never ?mind|change of plans?";
/**
 * The user takes back what Claude is working on and asks for something else: "actually, don't
 * open a PR, just push the branch", "forget that, just push it", "never mind, check the build".
 * Words must follow: "never mind" alone only stops the work.
 */
const changeOfMind = new RegExp(
  String.raw`^(?:(?:oh|um+|uh+|hey|okay|ok|sorry|varys)\W+)*(?:${takeBack}|(?:${redirect})\b)\W*[\p{L}\p{N}]`,
  "iu",
);

/** Said over Varys without wanting it to stop. */
const acknowledgement =
  /^(?:(?:okay|ok|great|good|nice|cool|right|yeah|yes|yep|sure|mm+|m+hm+|uh huh|aha|thanks|thank you|perfect|got it|i see|alright|wow)\W*)+$/i;

/** Only a sound or a word that asks nothing: "Um.", "Hmm", "So…". */
const filler = /^(?:(?:um+|uh+|hm+|mm+|er+|ah+|oh|so|well|like|and)\W*)+$/i;

/** "Start fresh", "clear the cache", "new conversation", "forget this conversation". */
export const startFresh =
  /\b(start (fresh|over|again from scratch)|clear (the |your )?(cache|context|conversation)|(start a |a )?new conversation|forget (this|the|our) conversation|reset (the |this )?conversation)\b/i;

export function wordCount(text: string): number {
  return text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

/** Words without case or punctuation, to tell the same words handed on twice. */
export function plain(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** "Okay", "yeah, great", "thanks": said to show the user heard, not to ask for anything. */
export function acknowledges(words: string): boolean {
  return acknowledgement.test(words);
}

/** "Stop", or words that end with "Stop.": the user wants what Claude is doing stopped. */
export function saysStop(text: string): boolean {
  const sentences = text.trim().split(/(?<=[.!?…])\s+/);
  return stopTask.test(text.trim()) || stopTask.test(sentences.at(-1) ?? "");
}

/** A reply that says nothing yet: "On it.", "Checking that…", "Mhm." */
export function isFiller(reply: string): boolean {
  return promisesWork(reply) || onlyListens(reply);
}

/** Nothing in it for the agent to act on, though the user said it: "Um.", "Okay, cool." */
export function saysNothing(words: string): boolean {
  return wordCount(words) === 0 || filler.test(words) || acknowledges(words) || onlyListens(words);
}

/** What of `answer` is left to say, once `skipped` was cut off: all of it if it isn't a sequel. */
export function unsaid(skipped: string, answer: string): string {
  const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
  if (collapse(answer) === collapse(skipped)) return "";
  return remainder(skipped, answer) || answer.trim();
}

/**
 * The words end like a sentence: "Check the build." The transcription puts the full stop where
 * it heard the user end, in any language, so no word list is needed.
 */
export function endsLikeSentence(text: string): boolean {
  return /[.!?…。？！]["'”’)\]]*$/.test(text.trim());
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
}

/**
 * Varys decides when the user's turn is over, not the live voice: once their words have come
 * in and the microphone has heard them stop, for a short while after a hand-off, a longer one
 * without, and longer still after words that stop mid-sentence. A hand-off while the user still
 * talks waits, so a sentence isn't cut in two.
 */
export function turnOver(turn: TurnTiming): boolean {
  const settledAt = turn.lastWordsAt + (turn.handedOn ? handOffSettleMs : wordsSettleMs);
  if (turn.now < settledAt) return false;
  if (!turn.canTell) {
    return turn.handedOn || turn.now - turn.lastWordsAt >= wordsOnlyEndMs;
  }
  const quiet = turn.handedOn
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
  | { act: "confirm" }
  | { act: "goodbye" };

/** What Varys knows about a turn and the conversation once the turn is over. */
export interface TurnSituation extends UnansweredSituation {
  /** Claude is working on a request. */
  working: boolean;
  /** Varys asked "Was that for me?" and waits for the answer. */
  confirming: boolean;
}

/**
 * What happens to the user's turn once it is over:
 * - take: Varys passes the words on; the live voice may have handed them on, or said "On it."
 * - let go: they weren't for Varys, or there was nothing in them; Varys stays quiet.
 * - answer: an agent asked the user something, and this is the answer, which goes to that
 *   agent alone; the live voice may say "Okay."
 * - listen: only Varys's name, to get its ear; nothing to pass on, but the live voice may say
 *   "Yes?".
 * - stop: "stop" while Claude works.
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
  if (situation.working && saysStop(words)) return { act: "stop" };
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
  return changeOfMind.test(words.trim()) ? "replace" : "addition";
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
 * Words said over the live voice's own reply that stop it: "stop", or three words or more
 * that aren't only an acknowledgement such as "okay, great".
 */
export function stopsLiveReply(words: string): boolean {
  const said = words.trim();
  return stopWords.test(said) || (wordCount(said) >= 3 && !acknowledges(said));
}

/** A few words said over Claude's answer stop it, unless they only acknowledge it. */
export function stopsAnswer(words: string): boolean {
  return stopWords.test(words) || !acknowledges(words);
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
  voiceNow: () => Voice;
}): boolean {
  if (situation.closeSpeechMs < bargeInMs || !situation.talkingNow) return false;
  return situation.voiceKnown ? situation.voiceNow() === "user" : true;
}
