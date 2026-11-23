// The words Varys acts on by itself, without asking a model, written once: its name as
// speech-to-text writes it, the small words said on the way to the point, and the words that
// stop Varys, take a request back, answer yes or no, or end the conversation. Everything else
// that listens builds on these lists, so a phrase means the same in every part of Varys. They
// are English only, for now; another language is another set of these lists.
//
// An entry is a regular expression for whole words, matched without case: "um+" is also "umm",
// and "never ?mind" is also "nevermind".

/** What speech-to-text puts between words: "Okay, could you…", "Um... what's…". */
export const gap = String.raw`[\s,.!?…-]+`;
/** Punctuation and space at the end of what was said. */
const end = String.raw`[\s,.!?…-]*$`;

/** A group that matches any one of `phrases`, for a regular expression. */
export function oneOf(phrases: readonly string[]): string {
  return `(?:${phrases.join("|")})`;
}

/** Any number of `words` at the start, each with what follows it: "Okay, so, um, ". */
export function leading(words: readonly string[]): string {
  return `^(?:${oneOf(words)}${gap})*`;
}

// Varys's name.

/** Varys's name, as speech-to-text writes it. */
export const nameSpellings = [
  "varys",
  "varis",
  "vares",
  "veris",
  "verys",
  "veries",
  "verus",
  "vary's",
  "barys",
  "baris",
];
/**
 * Real words speech-to-text also makes of the name. Said alone, "Very?", they call Varys; in a
 * sentence they are only words, as in "the Paris trip".
 */
export const nameSoundalikes = ["very", "vary", "varies", "various", "paris", "ferris"];
/** Varys's name, as a group for a regular expression. */
export const name = oneOf(nameSpellings);

/** Said just before the name: "Hey Varys". */
export const greetings = ["hey", "hi", "hello", "ok", "okay"];
/** "Hey" as speech-to-text sometimes writes it right before the name: "Hay Varys". */
export const heyMisheard = ["hay", "pay"];

// The small words around what the user means.

/** Said on the way to the point, meaning nothing yet: "Okay, so, um, could you…". */
export const leadIns = [...greetings, "so", "and", "um+", "uh+", "hm+", "oh", "well", "alright"];
/** Sounds and small words that ask nothing: "Um.", "Hmm", "So…". */
const fillers = ["um+", "uh+", "hm+", "mm+", "er+", "ah+", "oh", "so", "well", "like", "and"];
/** Said to show the user heard, not to ask for anything: "okay", "great", "got it". */
const acknowledgements = [
  "okay",
  "ok",
  "great",
  "good",
  "nice",
  "cool",
  "right",
  "yeah",
  "yes",
  "yep",
  "sure",
  "mm+",
  "m+hm+",
  "uh huh",
  "aha",
  "thanks",
  "thank you",
  "perfect",
  "got it",
  "i see",
  "alright",
  "wow",
];
/** Asking nicely, before the request itself: "please", "could you". */
export const politeAsks = ["please", "can you", "could you", "would you", "will you"];

const fillerOnly = new RegExp(String.raw`^(?:${oneOf(fillers)}\W*)+$`, "i");
const acknowledgementOnly = new RegExp(String.raw`^(?:${oneOf(acknowledgements)}\W*)+$`, "i");
/** What comes before a request: "Okay Varys, can you…". */
const requestLead = new RegExp(leading([...leadIns, ...politeAsks, ...nameSpellings]), "i");

/** Only a sound or a word that asks nothing: "Um.", "Hmm", "So…". */
export function saysOnlyFillers(words: string): boolean {
  return fillerOnly.test(words.trim());
}

/** "Okay", "yeah, great", "thanks": said to show the user heard, not to ask for anything. */
export function acknowledges(words: string): boolean {
  return acknowledgementOnly.test(words.trim());
}

/** What the user said, without "okay Varys, can you…" in front. */
export function withoutLeadIn(words: string): string {
  return words.trim().replace(requestLead, "").trim();
}

// Whether it was meant for Varys.

/** What a question or a request to an assistant starts with: "could you…", "play…", "what's…". */
export const requestOpeners = [
  // Asking.
  ...["(?:can|could|would|will) you", "i (?:need|want)", "i'd like", "let's", "please"],
  // Telling.
  ...["tell", "show", "play", "pause", "stop", "resume", "skip", "turn", "set", "remind", "send"],
  ...["call", "text", "email", "message", "open", "close", "find", "search", "look", "check"],
  ...["start", "write", "read", "add", "put", "make", "order", "book"],
  // Questions.
  ...["what", "what's", "whats", "how", "where", "when", "who", "why", "should"],
  ...["is", "are", "do", "does", "did"],
];
/** What putting Varys right starts with: "it's actually…", "no, I meant…", "that's wrong". */
export const corrections = [
  "actually",
  "(?:it'?s|it is|it was|that'?s|that is|they'?re|they are|he'?s|she'?s) (?:actually|not)",
  "i (?:meant|said|mean)",
  "you'?re wrong",
  "that'?s (?:wrong|not (?:right|it|true))",
  "not (?:that|quite)",
  "wrong",
];
/** Small talk: "how are you?". Claude answers it, but "On it." would be no answer. */
export const smallTalk = [
  "how are you",
  "how's it going",
  "how is it going",
  "what's up",
  "whats up",
  "are you there",
  "can you hear me",
  "good (?:morning|evening|night)",
];

// Stopping Varys.

/**
 * Stop Varys: what it is saying, and the work it is doing for the user. They count said on
 * their own, or as the last sentence: "stop the music" asks for something else.
 */
const stopPhrases = [
  "stop",
  "stop it",
  "stop that",
  "cancel",
  "cancel it",
  "cancel that",
  "cancel the task",
  "never ?mind",
  "forget it",
  "forget that",
  "enough",
];
/** Only stop what Varys is saying: the user wants a word in, and the work goes on. */
const holdPhrases = ["wait", "hold on", "quiet", "be quiet", "shut up", "shush"];

/** Said before a stop: "No, stop", "Okay Varys, cancel that", "Wait, never mind". */
const stopLead = leading([...leadIns, ...nameSpellings, "no", "actually", "wait", "please"]);
/** Said after a stop: "Stop, please", "Cancel that now, Varys". */
const stopTail = `(?:${gap}${oneOf(["please", "now", ...nameSpellings])})*`;
const stop = new RegExp(`${stopLead}${oneOf(stopPhrases)}${stopTail}${end}`, "i");
const hold = new RegExp(
  `${stopLead}${oneOf([...holdPhrases, ...stopPhrases])}${stopTail}${end}`,
  "i",
);

/** The last sentence of what was said: "No, that's the wrong one. Stop." → "Stop." */
function lastSentence(words: string): string {
  const sentences = words.trim().split(/(?<=[.!?…])\s+/);
  return sentences.at(-1) ?? "";
}

/**
 * "Stop", "cancel that", "never mind", or words that end with "Stop.": the user wants Varys to
 * stop, both what it is saying and the work behind it.
 */
export function saysStop(words: string): boolean {
  return stop.test(words.trim()) || stop.test(lastSentence(words));
}

/** "Wait", "hold on", "quiet", or any stop: the user wants Varys to stop talking. */
export function saysHold(words: string): boolean {
  return hold.test(words.trim()) || hold.test(lastSentence(words));
}

// Being done with what Varys watches.

/**
 * The user finished what they were doing, or asks how it went: "I'm done", "finished",
 * "that's it", "how was that?", "how did I do?".
 */
const donePhrases = [
  "(?:i'?m|i am|we'?re|we are|all) done",
  "done",
  "(?:i'?m |i am |all )?finished",
  "that'?s (?:it|all|enough)",
  "that was (?:it|the last one)",
  "how (?:was|is) (?:it|that|this|i)",
  "how did (?:i|it|that|this) (?:do|go|look)",
  "how'?d (?:i|it|that) (?:do|go|look)",
  "how many (?:was that|were there|did i do)",
  "what do you think",
];
/** Breathing out or settling before it: "Phew, I'm done", "Uff. Okay, how was it?". */
const doneLead = leading([...leadIns, "phew", "uff+", "pff+", "huh", "right", "yeah"]);
/** One word after it, mostly who it is said to: "How was it, Claude?", "I'm done now". */
const doneTail = String.raw`(?:${gap}[\p{L}']{1,12})?`;
const done = new RegExp(`${doneLead}${oneOf(donePhrases)}${doneTail}${end}`, "iu");
/** Sounds the transcript writes in brackets, "[sigh]", and their stray halves. */
const bracketed = /\[[^\]]*\]|[[\]]/g;

/**
 * "I'm done", "how was it?", or words that end with one: said while Varys watches them, the
 * user finished what they were showing and wants to hear about it.
 */
export function saysDone(words: string): boolean {
  const text = words.replace(bracketed, " ").trim();
  return done.test(text) || done.test(lastSentence(text));
}

// Changing their mind.

/** Said first when taking a request back: "actually, don't…", "no, instead…", "wait, cancel…". */
const takeBackOpeners = ["actually", "no", "wait"];
/** After one of those, these take the request back. */
const takeBacks = [
  "don'?t",
  "do not",
  "instead",
  "forget",
  "scratch",
  "cancel",
  "stop",
  "never ?mind",
];
/** These take the request back on their own: "forget that, just…", "never mind, …". */
const redirects = [
  "instead",
  "forget (?:that|it|about (?:that|it))",
  "scratch that",
  "never ?mind",
  "change of plans?",
];
const takeBack = String.raw`${oneOf(takeBackOpeners)}\W+(?:(?:no|wait)\W+)*${oneOf(takeBacks)}\b`;
const changeOfMind = new RegExp(
  String.raw`${leading([...leadIns, ...nameSpellings, "sorry"])}(?:${takeBack}|${oneOf(redirects)}\b)\W*[\p{L}\p{N}]`,
  "iu",
);

/**
 * The user takes back what Claude is working on and asks for something else: "actually, don't
 * open a PR, just push the branch", "forget that, just push it", "never mind, check the build".
 * Words must follow: "never mind" alone only stops the work.
 */
export function changesMind(words: string): boolean {
  return changeOfMind.test(words.trim());
}

// Words that went to the wrong chat.

/** Varys itself, as the user names it when words were meant for it: "you", "the home chat". */
const homeChat = [
  "you",
  name,
  `(?:the |my |your )?(?:home|general|main|own|${name}) (?:chat|one|session)`,
  "home",
];
/** Said when words went to a project's chat but were meant for Varys. */
const wrongChatPhrases = [
  `(?:that|it) was (?:meant |supposed to be )?(?:for|to) ${oneOf(homeChat)}`,
  String.raw`(?:that|it) (?:was ?n'?t|was not) (?:meant )?for (?:that|them|it|there|(?:the|my|your) [\p{L}' ]{1,30})`,
  "wrong (?:chat|session|place)",
  `i (?:meant|was talking to|was asking|was telling) ${oneOf(homeChat)}`,
];
/** "No, that was for you, not the website", "Wrong chat, Varys". */
const wrongChatTail = String.raw`(?:${gap}(?:not\b[\p{L}' ]{0,30}|instead|please|${name}))*`;
const wrongChat = new RegExp(
  `${leading([...leadIns, "no+", "nope", "sorry", "oops", "wait", "actually", ...nameSpellings])}${oneOf(wrongChatPhrases)}${wrongChatTail}${end}`,
  "iu",
);

/**
 * "No, that was for you", "that was for the home chat", "wrong chat": the user's last words were
 * meant for Varys's own chat, not the project chat they went to.
 */
export function saysWrongChat(words: string): boolean {
  return wrongChat.test(words.trim());
}

// Starting over and saying goodbye.

/** The user wants Claude to forget this conversation and start over. */
const freshStartPhrases = [
  "start (?:fresh|over|again from scratch)",
  "clear (?:the |your )?(?:cache|context|conversation)",
  "(?:start a |a )?new conversation",
  "forget (?:this|the|our) conversation",
  "reset (?:the |this )?conversation",
];
const freshStart = new RegExp(String.raw`\b${oneOf(freshStartPhrases)}\b`, "i");

/** "Start fresh", "new conversation": the user wants Claude to forget this conversation. */
export function asksFreshStart(words: string): boolean {
  return freshStart.test(words);
}

/** The user is done talking: "that's all", "bye". */
export const goodbyes = [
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
];
/** Words said around a goodbye that change nothing: "Okay, that's all for now, thanks". */
export const goodbyeExtras = [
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
];

// Answering yes or no.

/** A yes to a question such as "Allow?": "yeah", "go ahead", "do it". */
export const yesWords = [
  "yes",
  "yeah",
  "yep",
  "yup",
  "sure",
  "allow",
  "allowed",
  "ok",
  "okay",
  "go ahead",
  "do it",
  "approve",
  "approved",
  "fine",
  "alright",
  "all right",
  "please do",
  "go for it",
  "absolutely",
  "of course",
  "definitely",
  "certainly",
];
/** A no. Any of these in the answer makes it one: "yeah, no", "okay, don't", "wait". */
export const noWords = [
  "no",
  "nope",
  "not",
  "don't",
  "dont",
  "do not",
  "stop",
  "cancel",
  "deny",
  "denied",
  "wait",
  "never",
];
/** Phrases with a no in them that mean yes. */
export const yesDespiteNo = ["no problem", "no worries", "not a problem", "why not"];

// How the words end.

/**
 * The words trail off: "Varys, could you take a photo of me and..." The transcription writes
 * "..." where the user stopped in the middle of a thought, in any language: they are likely to
 * go on.
 */
export function trailsOff(text: string): boolean {
  return /(\.\.\.|…)["'”’)\]]*$/.test(text.trim());
}

/**
 * The words end like a sentence: "Check the build." The transcription puts the full stop where
 * it heard the user end, in any language, so no word list is needed. Words that trail off
 * ("…and...") don't.
 */
export function endsLikeSentence(text: string): boolean {
  return !trailsOff(text) && /[.!?。？！]["'”’)\]]*$/.test(text.trim());
}
