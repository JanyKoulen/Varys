import { greetings, heyMisheard, name, oneOf } from "./phrases.js";

// What speech-to-text makes of "Hey Varys": the name is spelled several ways.

const greeting = oneOf([...greetings, ...heyMisheard]);
/** Anything said just before it, up to a full stop or a comma. */
const before = String.raw`^(?:[^.!?]{0,40}[.!?,]\s*)?`;
const after = String.raw`(?![a-z])[\s,.!?-]*`;
const byName = String.raw`(?:${greeting}[\s,.!?-]+)?${name}`;
/** Either a spelling of the name, or a greeting followed by any word starting with V. */
const wakePhrase = new RegExp(
  String.raw`${before}(?:${byName}|${greeting}[\s,.!?-]+v[a-z']{2,8})${after}`,
  "i",
);
/** Only a spelling of the name, with or without a greeting before it. */
const namePhrase = new RegExp(`${before}${byName}${after}`, "i");
const onlyGreeting = new RegExp(String.raw`^[\s,.!?-]*(?:${greeting}[\s,.!?-]*)?$`, "i");

/** True when a transcript starts with the wake phrase. */
export function startsWithWakePhrase(transcript: string): boolean {
  return wakePhrase.test(transcript);
}

/**
 * Removes the wake phrase (and anything said just before it) from the start of a transcript.
 * Speech-to-text spells the name in several ways, so its common spellings are accepted.
 */
export function withoutWakePhrase(transcript: string): string {
  return without(wakePhrase, transcript);
}

/**
 * Removes Varys's name, as in "Hey Varys, yes", from the start of a transcript that wasn't
 * heard as a wake phrase, such as an answer. Unlike the wake phrase, a greeting before another
 * word with a V is kept: "Okay, very good" is an answer. Without the name, it is left whole.
 */
export function withoutName(transcript: string): string {
  return namePhrase.test(transcript) ? without(namePhrase, transcript) : transcript.trim();
}

function without(phrase: RegExp, transcript: string): string {
  const rest = transcript.replace(phrase, "").trim();
  return onlyGreeting.test(rest) ? "" : rest;
}
