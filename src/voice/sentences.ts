/**
 * Splits text that arrives in pieces, such as an agent's answer as it is written, into
 * sentences that can be spoken one at a time. A sentence ends at ".", "!", "?" or "…" followed
 * by a space, or at a line break. A full stop inside a number, a web address or a file name is
 * never followed by a space, so those are never split; common abbreviations and initials don't
 * end a sentence either. Markdown, code blocks and tags are dropped from what is returned.
 */
export interface SentenceSplitter {
  /**
   * Adds text and returns the sentences it completed. With `leadIn`, a reply that opens with a
   * word like "Sure," or "Got it," gives that word back on its own: it can be said while the
   * rest of the sentence is still being written. A long first sentence is also given back up to
   * its first comma, since the voice takes longer to start a long sentence than a short one.
   */
  push(text: string, leadIn?: boolean): string[];
  /** The writer paused: returns what is waiting if it already ends like a sentence. */
  pause(): string[];
  /** No more text follows: returns everything still waiting. */
  flush(): string[];
}

const enders = ".!?…";
const closers = "\"'”’)]*_";
const fence = "```";
/** Words that end with a full stop without ending the sentence. */
const abbreviations = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "sr",
  "jr",
  "st",
  "vs",
  "approx",
  "dept",
  "fig",
  "inc",
  "ltd",
  "mt",
]);

/** Words a reply opens with before a comma, said on their own as a person would. */
const leadIn =
  /^\s*(?:okay|ok|sure|yes|yeah|yep|yup|no|nope|done|got it|alright|all right|right|well|so|ah|oh|hmm|great|nice|perfect|cool|thanks|thank you|sorry|of course|good|absolutely|actually|honestly)\s*,(?=\s+\S)/i;

/** A first clause shorter than this isn't worth saying alone. */
const minClauseChars = 20;
/** A first clause longer than this takes as long to start as the whole sentence. */
const maxClauseChars = 90;
/** A first sentence this short starts quickly whole, so it isn't split. */
const shortSentenceChars = 80;

/**
 * Where the first clause of a long first sentence ends, after its comma, or undefined if the
 * sentence is short, has no comma where it helps, or hasn't come far enough to tell.
 */
function firstClause(text: string): number | undefined {
  if (text.includes(fence)) return undefined;
  const comma = /,(?=\s+\S)/.exec(text);
  if (comma === null) return undefined;
  const end = comma.index + 1;
  const clause = text.slice(0, end).trim();
  if (clause.length < minClauseChars || clause.length > maxClauseChars) return undefined;
  if (clause.includes("\n")) return undefined;
  const boundary = nextBoundary(text);
  // The sentence ended before the comma, or is short enough to say whole.
  if (boundary !== undefined && (boundary <= end || boundary <= shortSentenceChars)) {
    return undefined;
  }
  return end;
}

export function createSentenceSplitter(): SentenceSplitter {
  let buffer = "";
  /** Nothing was given back yet: only the very start of a reply can be a lead-in. */
  let atStart = true;
  /** Only a lead-in was given back yet: the first sentence may still be split at a comma. */
  let firstSentence = true;

  const take = (end: number, lead = false): string[] => {
    atStart = false;
    if (!lead) firstSentence = false;
    const piece = buffer.slice(0, end);
    buffer = buffer.slice(end);
    const spoken = speakable(piece);
    return spoken === "" ? [] : [spoken];
  };

  const drain = (): string[] => {
    const sentences: string[] = [];
    for (let end = nextBoundary(buffer); end !== undefined; end = nextBoundary(buffer)) {
      sentences.push(...take(end));
    }
    return sentences;
  };

  return {
    push(text, wantLeadIn = false) {
      buffer += text;
      const lead = wantLeadIn && atStart ? leadIn.exec(buffer) : null;
      // Only once more has come after the comma, so "Sure, " isn't cut from "Sure,thing".
      const said = lead === null ? [] : take(lead[0].length, true);
      const clause = wantLeadIn && firstSentence ? firstClause(buffer) : undefined;
      if (clause !== undefined) said.push(...take(clause));
      return [...said, ...drain()];
    },
    pause() {
      const sentences = drain();
      const waiting = buffer.trimEnd();
      if (!buffer.includes(fence) && endsSentence(waiting, waiting.length)) {
        sentences.push(...take(buffer.length));
      }
      return sentences;
    },
    flush() {
      const sentences = drain();
      sentences.push(...take(buffer.length));
      return sentences;
    },
  };
}

/** Where the first complete sentence in `text` ends, or undefined if none has ended yet. */
function nextBoundary(text: string): number | undefined {
  let lineStart = 0;
  /** Whether anything but space came before `i`: kept as it goes, so the scan stays linear. */
  let words = false;
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith(fence, i)) {
      // A code block is never spoken; it ends the sentence before it, and itself once closed.
      if (words) return i;
      const close = text.indexOf(fence, i + fence.length);
      if (close === -1) return undefined;
      return close + fence.length;
    }
    const char = text[i] ?? "";
    if (char === "\n") {
      if (words) return i + 1;
      lineStart = i + 1;
      continue;
    }
    if (char.trim() !== "") words = true;
    if (!enders.includes(char)) continue;
    let end = i + 1;
    while (end < text.length && enders.includes(text[end] ?? "")) end++;
    while (end < text.length && closers.includes(text[end] ?? "")) end++;
    if (end >= text.length) return undefined;
    if (!/\s/.test(text[end] ?? "")) {
      i = end - 1;
      continue;
    }
    // "1. " at the start of a line numbers a list item.
    if (char === "." && /^\s*\d+$/.test(text.slice(lineStart, i))) continue;
    if (char === "." && isAbbreviation(text.slice(lineStart, i))) continue;
    return end;
  }
  return undefined;
}

/**
 * Whether `text` ends a sentence beyond doubt: "?", "!" or "…", or a full stop right after a
 * word that isn't an abbreviation. Text that ends at a full stop after a number, as in "3.",
 * may go on as "3.5", so it doesn't count.
 */
export function endsClearly(text: string): boolean {
  const trimmed = text.trimEnd();
  // Inside a code block nothing is said.
  if ((trimmed.split(fence).length - 1) % 2 === 1) return false;
  if (!endsSentence(trimmed, trimmed.length)) return false;
  let i = trimmed.length;
  while (i > 0 && closers.includes(trimmed[i - 1] ?? "")) i--;
  if (trimmed[i - 1] !== ".") return true;
  return /\p{L}/u.test(trimmed[i - 2] ?? "");
}

/** Whether `text` ends like a sentence at `end`, e.g. before a pause. */
function endsSentence(text: string, end: number): boolean {
  let i = end;
  while (i > 0 && closers.includes(text[i - 1] ?? "")) i--;
  if (i === 0 || !enders.includes(text[i - 1] ?? "")) return false;
  const last = i - 1;
  if (text[last] !== ".") return true;
  const lineStart = text.lastIndexOf("\n", last) + 1;
  return !isAbbreviation(text.slice(lineStart, last));
}

/** Whether the word right before a full stop is an abbreviation or an initial. */
function isAbbreviation(before: string): boolean {
  const word = /([\p{L}.]+)$/u.exec(before)?.[1];
  if (word === undefined) return false;
  if (/^\p{Lu}$/u.test(word)) return true;
  // "e.g", "i.e", "U.S": letters with full stops between them.
  if (/^(\p{L}\.)+\p{L}$/u.test(word)) return true;
  return abbreviations.has(word.toLowerCase());
}

/**
 * A path from the root, a drive or the home folder: "/Users/me/.claude/tmp/msg.txt",
 * "C:\Users\me\notes.md", "~/Pictures".
 */
const fullPath = /(^|[\s("'`[])((?:(?:~|\.{1,2})?\/|[A-Za-z]:[\\/])[^\s"'`()[\]<>]+)/g;
/** A path within a folder that ends in a file: "src/cli/switchboard.ts", "src\cli\view.ts". */
const filePath =
  /(^|[\s("'`[])((?:[\w@+-][\w.@+-]*[\\/])+[\w@+-][\w.@+-]*\.[A-Za-z]\w{0,7})(?=$|[\s"'`)\],;:!?]|\.(?:\s|$))/g;

/**
 * A path as it is said: its last part, "msg.txt" or "Pictures", since the folders on the way
 * mean nothing out loud. A path with one part, like "/tmp", is said as it is.
 */
function lastPart(lead: string, path: string): string {
  const end = /[.,;:!?]+$/.exec(path)?.[0] ?? "";
  const parts = path
    .slice(0, path.length - end.length)
    .split(/[\\/]/)
    .filter((part) => part !== "" && part !== "~" && part !== "." && part !== "..");
  const last = parts.at(-1);
  if (last === undefined || (parts.length < 2 && path.startsWith("/"))) return `${lead}${path}`;
  return `${lead}${last}${end}`;
}

/**
 * Text as it should be said: no code blocks, tool notes, tags, markdown marks or list bullets,
 * links as their words, web addresses as their site and file paths as their last part.
 */
export function speakable(text: string): string {
  const spoken = text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    // Blocks such as <system-reminder> or <function_calls> are notes, not words to say.
    .replace(/<([a-z]\w*[-_][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?[a-z][\w-]*\b[^>]*>/gi, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\bhttps?:\/\/(?:www\.)?([^\s/?#]+)\S*/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(fullPath, (_, lead: string, path: string) => lastPart(lead, path))
    .replace(filePath, (_, lead: string, path: string) => lastPart(lead, path))
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/gm, "")
    .replace(/\*\*|__|~~|\*/g, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(spoken) ? spoken : "";
}
