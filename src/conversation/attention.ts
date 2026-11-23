import {
  corrections,
  gap,
  goodbyeExtras,
  goodbyes,
  greetings,
  leadIns,
  leading,
  name,
  nameSoundalikes,
  nameSpellings,
  oneOf,
  requestOpeners,
  smallTalk,
} from "../voice/phrases.js";

// Whether words heard without the wake word were meant for Varys, decided from the words alone,
// with no model call. "unsure" makes Varys ask "Was that for me?" instead of staying quiet.

export interface ForVarys {
  verdict: "yes" | "unsure" | "no";
  /** In plain words, for the trace. */
  reason: string;
}

/**
 * The name said first, after any lead-in: "Okay, so, Varys, …". A real word speech-to-text makes
 * of the name counts too when a comma sets it off, as the name is: "Paris, the music stopped."
 * Nobody starts a sentence to someone that way, while it is how a user's "Varys" over loud
 * music came out.
 */
const nameFirst = String.raw`${leading(leadIns)}(?:${name}\b|${oneOf(nameSoundalikes)}(?=\s*,))`;
/** The name said last: "thanks, Varys". */
const nameLast = String.raw`\b${name}\W*$`;
/**
 * Said to Varys: its name first or last, "Varys, what's the weather?" or "thanks, Varys". Not
 * the name inside a sentence, as in "the Varys project".
 */
const named = new RegExp(`${nameFirst}|${nameLast}`, "i");
const withoutNameFirst = new RegExp(`${nameFirst}(?:${gap})?`, "i");
const withoutNameLast = new RegExp(`(?:${gap})?${nameLast}`, "i");
/** "Very?": a real word speech-to-text makes of the name is the name only said alone. */
const soundalikeAlone = new RegExp(
  String.raw`^(?:${oneOf(greetings)}${gap})?${oneOf(nameSoundalikes)}[\s,.!?…-]*$`,
  "i",
);
/** Questions and requests, as the user puts them to an assistant. */
const request = new RegExp(
  String.raw`${leading([...leadIns, "also", "actually", "please"])}${oneOf(requestOpeners)}\b`,
  "i",
);
/** "It's actually the 18 Pro", "No, I meant my liked songs": the user puts Varys right. */
const correction = new RegExp(
  String.raw`${leading([...leadIns, "no", "nope", "nah"])}${oneOf(corrections)}\b`,
  "i",
);
/** "How are you?": small talk, which "On it." would be no answer to. */
const chat = new RegExp(String.raw`^${oneOf(smallTalk)}\b`, "i");
/** Words that say nothing on their own: "Varys, um", "Hey Varys, okay", "Thanks, Varys". */
const empty = new RegExp(
  `^(?:${oneOf([...leadIns, "yeah", "yes", "yep", "no", "thanks", "thank you", "please"])}(?:${gap}|$))*$`,
  "i",
);

/** Words that correct what Varys just said: meant for Varys though they ask nothing. */
export function correctsVarys(words: string): boolean {
  return correction.test(words.trim());
}

/** Said to Varys by name, first or last. */
export function namesVarys(words: string): boolean {
  return named.test(words.trim());
}

/** What is said besides Varys's name, when it is said to Varys by name. */
function besidesName(text: string): string | undefined {
  if (!named.test(text)) return undefined;
  return text.replace(withoutNameFirst, "").replace(withoutNameLast, "").trim();
}

/**
 * Something said to Varys by name, more than the name and a filler: "Varys, try to listen for a
 * clap", "Varys, how are you?", "bye, Varys". The words are already heard, so they are passed
 * on at once, and Varys answers them the way it answers anything said in a conversation.
 */
export function speaksToVarys(words: string): boolean {
  const rest = besidesName(words.trim());
  return rest !== undefined && !empty.test(rest);
}

/**
 * Only Varys's name, maybe with a filler: "Varys?", "Hey Varys, um", or a word it is often
 * misheard as, said alone: "Very?". The user wants its ear.
 */
export function callsVarys(words: string): boolean {
  const text = words.trim();
  const rest = besidesName(text);
  return rest === undefined ? soundalikeAlone.test(text) : empty.test(rest);
}

/**
 * A request or question put to Varys by name, e.g. "Varys, could you play some jazz?", which
 * Varys can promise to work on before the agent has read it. Not small talk or a goodbye.
 */
export function asksVarys(words: string): boolean {
  const text = words.trim();
  const rest = besidesName(text);
  if (rest === undefined || empty.test(rest) || chat.test(rest)) return false;
  return !saysGoodbye(text) && request.test(rest);
}

/** Asked as a question: the transcription ends it with a question mark, in any language. */
function asksQuestion(text: string): boolean {
  return /[?？]["'”’)\]]*$/.test(text);
}

export interface AttentionContext {
  busyRoom: boolean;
  recentlyTalked: boolean;
  justSpoke?: boolean;
  yourVoice?: boolean;
}

/**
 * `busyRoom`: a TV or music was on, so only Varys's name counts. `recentlyTalked`: a
 * conversation with Varys ended moments ago, so a request is likely more of it. `justSpoke`:
 * Varys said something there moments ago, e.g. a routine's greeting or a chat's news, so a
 * question or request is likely about it: "what compensation?" after "Railway wrote about
 * compensation". `yourVoice`: Varys knew it was the user's voice. Without that, a question
 * after Varys spoke may as well be someone else's, or the user's to someone else, so Varys asks
 * "Was that for me?" instead of answering.
 */
export function forVarys(words: string, context: AttentionContext): ForVarys {
  const text = words.trim();
  if (text === "") return { verdict: "no", reason: "nothing in it came through as words" };
  if (named.test(text)) return { verdict: "yes", reason: "it was said to Varys by name" };
  if (context.busyRoom) {
    return { verdict: "no", reason: "a TV or music was on, and it didn't name Varys" };
  }
  const answersVarys =
    context.justSpoke === true &&
    (request.test(text) || asksQuestion(text) || correction.test(text));
  if (answersVarys && context.yourVoice === true) {
    return { verdict: "yes", reason: "it answered what Varys had just said" };
  }
  if (!request.test(text)) {
    if (answersVarys) {
      return {
        verdict: "unsure",
        reason: "it may answer what Varys had just said, but Varys couldn't tell it was your voice",
      };
    }
    return { verdict: "no", reason: "it didn't sound like a question or a request" };
  }
  if (context.recentlyTalked) {
    return { verdict: "yes", reason: "it sounded like a request, just after a conversation" };
  }
  return { verdict: "unsure", reason: "it sounded like a question or a request" };
}

/**
 * What is left of a word without its vowels, with f, b and v as one sound: "varies", "berries",
 * "Barry's", "fairies" and "Veres" all come out "vrs", as Varys does.
 */
function sounds(word: string): string {
  return word
    .toLowerCase()
    .replace(/[^a-z]/g, "")
    .replace(/[fbv]/g, "v")
    .replace(/z/g, "s")
    .replace(/[aeiouyh]/g, "")
    .replace(/(.)\1+/g, "$1");
}

const leadIn = new RegExp(`^${oneOf(leadIns)}$`, "i");
/**
 * Openers of a request that seldom come second or third in a sentence by chance, unlike "is",
 * or "show" and "play", which are things too.
 */
const firmOpeners = [
  ...["(?:can|could|would|will) you", "please", "tell", "remind", "turn", "pause", "skip"],
  ...["what", "what's", "whats", "how", "where", "when", "who", "why"],
];
/** A request after a word or two the name was misheard as: "There is, play some jazz." */
const askAfterName = new RegExp(String.raw`^(?:\S+\s+){1,2}${oneOf(firmOpeners)}\b`, "i");

/**
 * Whether words a small model on this computer heard may be meant for Varys, so they are worth
 * sending to the user's transcription to find out. It mishears the name, so anything that
 * sounds like it counts: "Berries, play some jazz", "Okay very, turn off the lights". Whether
 * the speech was meant for Varys is then decided on the transcription's words, by `forVarys`.
 */
export function mayBeForVarys(words: string, context: AttentionContext): boolean {
  const text = words.trim();
  if (forVarys(text, context).verdict !== "no") return true;
  const all = text.split(/[\s,.!?…-]+/).filter(Boolean);
  if (all.some((word) => sounds(word) === "vrs")) return true;
  // "Very" and "vary" are common words, so only first, after a greeting, or last.
  const first = all.find((word) => !leadIn.test(word));
  if ([first, all.at(-1)].some((word) => word !== undefined && sounds(word) === "vr")) return true;
  if (context.busyRoom) return false;
  return askAfterName.test(text.replace(/[,.!?…]/g, ""));
}

const goodbyeSet = new Set(goodbyes);
const aroundGoodbye = new Set([...goodbyeExtras, ...nameSpellings]);
const spellings = new Set(nameSpellings);

/** "That's all", "thanks Varys", "okay bye": the user is done talking. */
export function saysGoodbye(words: string): boolean {
  const all = words
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^a-z' ]+/g, " ")
    .replace(/\bthank you\b/g, "thanks")
    .split(/\s+/)
    .filter(Boolean);
  if (all.length === 0 || all.length > 8) return false;
  const core = all.filter((word) => !aroundGoodbye.has(word)).join(" ");
  if (core === "") {
    // "Thanks" alone is part of talking; "thanks Varys" ends it.
    return all.includes("thanks") && all.some((word) => spellings.has(word));
  }
  return goodbyeSet.has(core);
}
