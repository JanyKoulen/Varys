// Whether words heard without the wake word were meant for Varys, decided from the words alone,
// with no model call. "unsure" makes Varys ask "Was that for me?" instead of staying quiet.

export interface ForVarys {
  verdict: "yes" | "unsure" | "no";
  /** In plain words, for the trace. */
  reason: string;
}

/** What speech-to-text puts between words: "Okay, could you…", "Um... what's…". */
const gap = "[\\s,.!?…-]+";
/** Varys's name, and how speech-to-text tends to hear it. */
const name = "(?:varys|varis|vares|verys|veris|verus|vary's)";
/**
 * Said to Varys: its name first or last, "Varys, what's the weather?" or "thanks, Varys". Not
 * the name inside a sentence, as in "the Varys project".
 */
const named = new RegExp(
  `^(?:(?:hey|hi|ok|okay|so|and|um|uh|oh)${gap})*${name}\\b|\\b${name}\\W*$`,
  "i",
);
/** Questions and requests, as the user puts them to an assistant. */
const request = new RegExp(
  `^(?:(?:hey|hi|ok|okay|so|and|also|um|uh|oh|actually|please)${gap})*(?:(?:can|could|would|will)\\s+you|i\\s+(?:need|want)|i'd\\s+like|let's|please|tell|show|play|pause|stop|resume|skip|turn|set|remind|send|call|text|email|message|open|close|find|search|look|check|start|write|read|add|put|make|order|book|what|what's|whats|how|where|when|who|why|is|are|do|does|did|should)\\b`,
  "i",
);

/** "It's actually the 18 Pro", "No, I meant my liked songs": the user puts Varys right. */
const correction =
  /^(?:(?:no|nope|nah|well|um|uh|oh)[\s,.!?…-]+)*(?:actually\b|(?:it'?s|it is|it was|that'?s|that is|they'?re|they are|he'?s|she'?s)\s+(?:actually|not)\b|i\s+(?:meant|said|mean)\b|you'?re\s+wrong\b|that'?s\s+(?:wrong|not\s+(?:right|it|true))\b|not\s+(?:that|quite)\b|wrong\b)/i;

/** Words that correct what Varys just said: meant for Varys though they ask nothing. */
export function correctsVarys(words: string): boolean {
  return correction.test(words.trim());
}

/** Said to Varys by name, first or last. */
export function namesVarys(words: string): boolean {
  return named.test(words.trim());
}

/** Small talk: "Varys, how are you?". Claude answers it, but "On it." would be no answer. */
const smallTalk =
  /^(?:how\s+are\s+you|how's\s+it\s+going|how\s+is\s+it\s+going|what's\s+up|whats\s+up|are\s+you\s+there|can\s+you\s+hear\s+me|good\s+(?:morning|evening|night))\b/i;

/** Words that say nothing on their own: "Varys, um", "Hey Varys, okay", "Thanks, Varys". */
const empty = new RegExp(
  `^(?:(?:hey|hi|hello|ok|okay|so|and|um+|uh+|hm+|oh|well|yeah|yes|yep|no|thanks|thank you|please)(?:${gap}|$))*$`,
  "i",
);

/** What is said besides Varys's name, when it is said to Varys by name. */
function besidesName(text: string): string | undefined {
  if (!named.test(text)) return undefined;
  return text
    .replace(
      new RegExp(`^(?:(?:hey|hi|ok|okay|so|and|um|uh|oh)${gap})*${name}\\b(?:${gap})?`, "i"),
      "",
    )
    .replace(new RegExp(`(?:${gap})?\\b${name}\\W*$`, "i"), "")
    .trim();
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

/** Only Varys's name, maybe with a filler: "Varys?", "Hey Varys, um". The user wants its ear. */
export function callsVarys(words: string): boolean {
  const rest = besidesName(words.trim());
  return rest !== undefined && empty.test(rest);
}

/**
 * A request or question put to Varys by name, e.g. "Varys, could you play some jazz?", which
 * Varys can promise to work on before the agent has read it. Not small talk or a goodbye.
 */
export function asksVarys(words: string): boolean {
  const text = words.trim();
  const rest = besidesName(text);
  if (rest === undefined || empty.test(rest) || smallTalk.test(rest)) return false;
  return !saysGoodbye(text) && request.test(rest);
}

/**
 * `busyRoom`: a TV or music was on, so only Varys's name counts. `recentlyTalked`: a
 * conversation with Varys ended moments ago, so a request is likely more of it.
 */
export function forVarys(
  words: string,
  context: { busyRoom: boolean; recentlyTalked: boolean },
): ForVarys {
  const text = words.trim();
  if (text === "") return { verdict: "no", reason: "nothing in it came through as words" };
  if (named.test(text)) return { verdict: "yes", reason: "it was said to Varys by name" };
  if (context.busyRoom) {
    return { verdict: "no", reason: "a TV or music was on, and it didn't name Varys" };
  }
  if (!request.test(text)) {
    return { verdict: "no", reason: "it didn't sound like a question or a request" };
  }
  if (context.recentlyTalked) {
    return { verdict: "yes", reason: "it sounded like a request, just after a conversation" };
  }
  return { verdict: "unsure", reason: "it sounded like a question or a request" };
}

const fillers = new Set([
  "ok",
  "okay",
  "alright",
  "great",
  "cool",
  "perfect",
  "then",
  "so",
  "and",
  "cheers",
  "now",
  "for",
  "no",
  "thanks",
  "varys",
]);
const goodbyes = new Set([
  "that's all",
  "that is all",
  "that's it",
  "that will be all",
  "that'll be all",
  "goodbye",
  "good bye",
  "bye",
  "bye bye",
  "we're done",
  "i'm done",
  "see you",
  "see you later",
  "nothing else",
  // "Sleep", "go to sleep, Varys": put Varys to rest at once, without waiting out the quiet.
  "sleep",
  "go to sleep",
  "you can sleep",
  "you can go to sleep",
  "go back to sleep",
  "back to sleep",
  "stop listening",
  "you can stop listening",
]);

/** "That's all", "thanks Varys", "okay bye", "go to sleep": the user is done talking. */
export function saysGoodbye(words: string): boolean {
  const all = words
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^a-z' ]+/g, " ")
    .replace(/\bthank you\b/g, "thanks")
    .split(/\s+/)
    .filter(Boolean);
  if (all.length === 0 || all.length > 8) return false;
  const core = all.filter((word) => !fillers.has(word)).join(" ");
  if (core === "") {
    // "Thanks" alone is part of talking; "thanks Varys" ends it.
    return all.includes("varys") && all.includes("thanks");
  }
  return goodbyes.has(core);
}
