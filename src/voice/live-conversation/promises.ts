/** Words that open a reply without saying anything: "Okay,", "Sure thing." */
const fillers =
  "(?:(?:okay|ok|sure(?: thing)?|yes|yeah|yep|alright|all right|right|got it|of course|no problem|absolutely)\\W+)*";
const doing =
  "(?:i'?m\\s+)?(?:getting|sending|checking|looking|opening|playing|starting|putting|finding|pulling|bringing|working on|doing)\\b";
const willDo =
  "(?:i'?ll|i will|let me)\\s+(?:get|send|check|look|open|play|start|put|find|pull|bring|work|do)\\b";
const promise = new RegExp(
  `^${fillers}(?:on it\\b|will do\\b|right away\\b|coming up\\b|one (?:moment|sec)|${doing}|${willDo})`,
  "i",
);

/**
 * The live voice says it is doing something, like "Okay, getting that on." It can't do anything
 * itself, so only a hand-off makes that true. A question promises nothing.
 */
export function promisesWork(reply: string): boolean {
  const said = reply.trim().replace(/[’]/g, "'");
  if (said.endsWith("?")) return false;
  return said.split(/(?<=[.!?])\s+/).some((sentence) => promise.test(sentence));
}

/**
 * "Mhm.", "Yeah.", "I see.": the live voice listening while the user thinks, not an answer. Each
 * word is followed by a pause or the end, and can be read only one way: otherwise a long "Hmmmm"
 * or many "Mm-"s followed by more words took exponential time to turn down, and froze Varys.
 */
const listening =
  /^(?:(?:m+(?:hm+|m)|hm+|uh[- ]?h?uh|uh-?h+|aha|ah|oh|yeah|yep|yes|right|i see|okay|ok|sure|go on|got it)(?:[\s.,!?…-]+|$))+$/i;

/** The live voice only showed it was listening: "Mhm.", "Yes?", "I see." */
export function onlyListens(reply: string): boolean {
  return listening.test(reply.trim());
}
