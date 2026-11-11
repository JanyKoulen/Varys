import type { HeardUser, Voice } from "../voice/attention.js";
import { onlyListens, promisesWork } from "../voice/live-conversation/promises.js";
import { remainder } from "../voice/speech.js";
import { parseApproval } from "./approve.js";
import { correctsVarys, forVarys, namesVarys } from "./attention.js";
import { stopTask } from "./conversation-router.js";

// The decisions a conversation turns on, each a small function of what Varys knows at that
// moment: whether what was said is meant for Varys, whether the user's turn is over, and
// whether Varys should speak now. They keep no state and start no timers; the conversation
// (live-voice.ts) keeps those and asks these.

/** The user's turn is over once they have paused this long. */
export const turnPauseMs = 1500;
/**
 * How long after the user's turn the live voice has to reply or hand it on, before Varys
 * deals with it itself: the words are already here, so every second more is only waiting.
 */
export const replyWaitMs = 1000;
/** How long after "On it." the live voice has to actually hand the words on. */
export const promiseWaitMs = 1000;
/**
 * Varys takes a turn the live voice left only once the microphone has heard no close speech
 * for this long: the user's words come in late and can pause while they go on.
 */
export const userDoneMs = 1000;
/** How much longer Varys waits for that, at most, e.g. with a TV close by. */
export const userDoneMaxMs = 4000;
/**
 * The live voice's reply waits until the microphone has heard no close speech for this long,
 * so it doesn't start while the user is still talking.
 */
export const liveQuietMs = 600;
/**
 * A filler such as "Checking…" waits longer: it says nothing, so it is only worth saying once
 * the user has clearly stopped, not in a pause to think.
 */
export const fillerQuietMs = 1200;
/**
 * A short reply from the live voice, e.g. "Okay, checking that.", is dropped if it would wait
 * longer than this behind Claude's answer: by then it no longer fits.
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

/** More than Varys's name and a filler or two: "It's actually the 18 Pro, Varys". */
export function saysMore(text: string): boolean {
  const rest = text.replace(
    /\b(?:varys|varis|vares|verys|veris|verus|hey|hi|ok|okay|um|uh|oh)\b/gi,
    "",
  );
  return wordCount(rest) >= 3;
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

/** Close speech heard this recently: the user may not be done. */
export function talkedWithin(lastCloseAt: number | undefined, now: number, ms: number): boolean {
  return lastCloseAt !== undefined && now - lastCloseAt < ms;
}

// Is the turn over?

/** What the live voice is given to deal with the user's turn, once they paused. */
export function replyWait(reply: string): number {
  return promisesWork(reply) ? promiseWaitMs : replyWaitMs;
}

/**
 * The user is done, as far as the microphone can tell: no close speech for `userDoneMs`, or
 * Varys has waited `userDoneMaxMs` for that since `waitingSince`, e.g. with a TV close by.
 */
export function userDone(lastCloseAt: number | undefined, now: number, waitingSince: number) {
  return !talkedWithin(lastCloseAt, now, userDoneMs) || now - waitingSince >= userDoneMaxMs;
}

/** One thing the user said, as the live voice dealt with it. */
export interface TurnSoFar {
  text: string;
  /** The live voice handed it on. */
  handedOn: boolean;
  /** The live voice replied to it, with `reply`. */
  replied: boolean;
  reply: string;
}

/**
 * What happens to a turn once the live voice's time to deal with it is up:
 * - handed on: the live voice did; nothing more to do.
 * - stop: "stop" while Claude works, which the live voice may only have replied to.
 * - confirm: the answer to "Was that for me?", which the live voice didn't hand on.
 * - unanswered: the live voice neither replied nor handed it on; Varys decides.
 * - promised: it said "On it." without handing it on.
 * - replied: it answered the turn itself.
 */
export type AfterTurn = "handed on" | "stop" | "confirm" | "unanswered" | "promised" | "replied";

export function afterTurn(
  turn: TurnSoFar,
  situation: { working: boolean; confirming: boolean },
): AfterTurn {
  if (turn.handedOn) return "handed on";
  if (situation.working && saysStop(turn.text)) return "stop";
  if (situation.confirming && parseApproval(turn.text) !== "unclear") return "confirm";
  // "Yes." to "It's actually the 18 Pro, Varys" only shows the live voice heard its name.
  if (!turn.replied || (onlyListens(turn.reply) && saysMore(turn.text))) return "unanswered";
  if (promisesWork(turn.reply)) return "promised";
  return "replied";
}

// Is it meant for Varys?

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
 * - addition: Claude is still working, so the words join that request instead of a second run
 *   piling on; a short bit is kept until it is done if it can't join now.
 * - request: something new for Claude.
 */
export function whileBusy(
  words: string,
  situation: BusySituation,
): "acknowledgement" | "addition" | "request" {
  const recent = situation.sinceSaid !== undefined && situation.sinceSaid < acknowledgeMs;
  if ((situation.working || recent) && !situation.asked && acknowledges(words)) {
    return "acknowledgement";
  }
  return situation.running ? "addition" : "request";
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

/**
 * Whether to say the live voice's reply now, wait for the user to stop, or let it go:
 * it waits while the microphone hears close speech, a filler longer, and after `liveLateMs`
 * a filler is dropped while a real reply is said anyway.
 */
export function liveReplyNow(situation: {
  reply: string;
  lastCloseAt: number | undefined;
  now: number;
  /** When the reply started waiting. */
  since: number;
}): "say" | "wait" | "drop" {
  const fill = isFiller(situation.reply);
  if (!talkedWithin(situation.lastCloseAt, situation.now, fill ? fillerQuietMs : liveQuietMs)) {
    return "say";
  }
  if (situation.now - situation.since < liveLateMs) return "wait";
  return fill ? "drop" : "say";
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
 * Close speech over Claude's answer stops it at once once it lasts `bargeInMs`; once Varys
 * knows the user's voice, only their voice does. `voiceNow` is asked only then, since telling
 * a voice runs a model.
 */
export function bargesIn(situation: {
  closeSpeechMs: number;
  voiceKnown: boolean;
  voiceNow: () => Voice;
}): boolean {
  if (situation.closeSpeechMs < bargeInMs) return false;
  return situation.voiceKnown ? situation.voiceNow() === "user" : true;
}
