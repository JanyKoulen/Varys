import { greetings, heyMisheard, name, oneOf } from "./phrases.js";

// What speech-to-text makes of "Hey Varys": the name is spelled several ways.

const greeting = oneOf([...greetings, ...heyMisheard]);
/** Either a spelling of the name, or a greeting followed by any word starting with V. */
const wakePhrase = new RegExp(
  String.raw`^(?:[^.!?]{0,40}[.!?,]\s*)?(?:(?:${greeting}[\s,.!?-]+)?${name}|${greeting}[\s,.!?-]+v[a-z']{2,8})(?![a-z])[\s,.!?-]*`,
  "i",
);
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
  const rest = transcript.replace(wakePhrase, "").trim();
  return onlyGreeting.test(rest) ? "" : rest;
}
