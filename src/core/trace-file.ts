import { appendFileSync, mkdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { removeFilesBefore } from "./files.js";
import { hideSecrets } from "./secrets.js";
import { errorCode, errorMessage } from "./unknown.js";
import { wordCount } from "./words.js";

/**
 * A day's trace: everything `varys start` printed, plus what it leaves out of the terminal
 * without --verbose, such as what was heard, what the agent was asked, every tool it used and
 * its full answer, with passwords and keys hidden. Kept on this computer only, for a week.
 */
export interface TraceFile {
  write(text: string): void;
  /** Today's file. */
  readonly path: string;
}

export interface TraceFileOptions {
  dir: string;
  now?: () => Date;
  keepDays?: number;
  /** The most a day's file grows to; past it, one last line says the trace was cut. */
  maxBytes?: number;
  /**
   * Told once when the file can't be written, e.g. on a full disk. Tracing tries again a minute
   * later, and is told again only once it worked in between.
   */
  onError?: (message: string) => void;
}

const prefix = "varys-";
const suffix = ".log";
/** How long tracing waits after a failed write before it tries again. */
const retryMs = 60_000;
/** A day's file stops here, so a chatty source can't fill the disk. */
const defaultMaxBytes = 50 * 1024 * 1024;
/** What `varys start` logs when a live conversation opens; a conversation's trace starts here. */
const conversationStartMarker = "heard Hey Varys on ";

function day(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${String(date.getDate()).padStart(2, "0")}`;
}

export function traceFilePath(dir: string, date: Date): string {
  return join(dir, `${prefix}${day(date)}${suffix}`);
}

/** The size of the file at `path`, or 0 when there is none yet. */
function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function createTraceFile(options: TraceFileOptions): TraceFile {
  const now = options.now ?? (() => new Date());
  const keepDays = options.keepDays ?? 7;
  const maxBytes = options.maxBytes ?? defaultMaxBytes;
  let today = "";
  /** How big today's file is, and whether it was cut. */
  let size = 0;
  let cut = false;
  /** When writing last failed, while it hasn't worked since. */
  let failedAt: number | undefined;

  /** Deletes trace files older than `keepDays`. */
  const prune = (date: Date) => {
    const oldest = new Date(date);
    oldest.setDate(oldest.getDate() - keepDays + 1);
    const cutoff = `${prefix}${day(oldest)}${suffix}`;
    removeFilesBefore(options.dir, { prefix, suffix }, cutoff);
  };

  return {
    get path() {
      return traceFilePath(options.dir, now());
    },
    write(text) {
      const date = now();
      if (failedAt !== undefined && Math.abs(date.getTime() - failedAt) < retryMs) return;
      try {
        if (day(date) !== today) {
          mkdirSync(options.dir, { recursive: true, mode: 0o700 });
          today = day(date);
          prune(date);
          size = sizeOf(traceFilePath(options.dir, date));
          cut = size >= maxBytes;
        }
        if (cut) return;
        // A key the agent read or wrote, or one in a command it ran, stays out of the file.
        let line = `${hideSecrets(text)}\n`;
        if (size + Buffer.byteLength(line) > maxBytes) {
          line = "(today's trace was cut here, at its size limit; it goes on tomorrow)\n";
          cut = true;
        }
        const append = () =>
          appendFileSync(traceFilePath(options.dir, date), line, { mode: 0o600 });
        try {
          append();
        } catch (error) {
          // The folder went away, e.g. the user cleared the logs to make room.
          if (errorCode(error) !== "ENOENT") throw error;
          mkdirSync(options.dir, { recursive: true, mode: 0o700 });
          size = 0;
          append();
        }
        size += Buffer.byteLength(line);
        failedAt = undefined;
      } catch (error) {
        today = "";
        if (failedAt === undefined) options.onError?.(errorMessage(error));
        failedAt = date.getTime();
      }
    },
  };
}

/**
 * The last conversation in a trace: from the last time "Hey Varys" was heard, or the last
 * `fallbackLines` lines if there was no conversation.
 */
export function lastConversation(text: string, fallbackLines = 100): string {
  const lines = text.replace(/\n$/, "").split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    if (lines[index]?.includes(conversationStartMarker)) {
      return lines.slice(index).join("\n");
    }
  }
  return lines.slice(-fallbackLines).join("\n");
}

/** A trace with what shouldn't be shared left out, and how much that was. */
export interface SharedTrace {
  text: string;
  /** Copies of the user's profile left out of agents' prompts. */
  profiles: number;
  /** Things Varys heard and ignored whose words were left out. */
  ignored: number;
}

/** The lines around the user's profile in an agent's prompt (see `profileSection`). */
const profileStart = /^(\s*)<profile>\s*$/;
const profileEnd = /^\s*<\/profile>\s*$/;

/**
 * Lines that say Varys let words go: `stayed quiet about "…": why`, where reasons hold no
 * quotes, so the words end at the last one, and a bit said while Claude worked that was too
 * little to act on.
 */
const letGo = [/(stayed quiet about ")(.*)(")/, /(let go of ")(.*)(", said while Claude worked)/];
/** Words that answered an agent's question went to whoever asked: they weren't ignored. */
const answeredAQuestion = /": it was the answer to a question/;
/** The words Varys is about to ask "Was that for me?" about. */
const askedAbout = [
  /heard "(.*)" on .+ without the wake word: /,
  // Older traces: asked about in a conversation.
  /the live voice didn't answer "(.*)", and /,
];
/** The words asked about weren't for Varys, or nobody said they were. */
const notForVarys = /the user said it wasn't for Varys|nobody answered "Was that for me\?"/;
const forVarys = /the user said it was for Varys/;

/** Something Varys heard and ignored. */
interface Phrase {
  /** The words, with their spacing evened out. */
  words: string;
  /** What is shown instead, e.g. "[5 words]". */
  placeholder: string;
  /** Three words or more: found anywhere, even run into the next words in a transcript. */
  anywhere?: {
    pattern: RegExp;
    /** Its longest word, in every match: a quick check before the pattern. */
    anchor: string;
  };
}

/** What Varys heard and ignored, found by its words. */
interface Phrases {
  /** By their words with the spacing evened out. */
  whole: Map<string, Phrase>;
  /** Those long enough to be left out wherever they show. */
  anywhere: Phrase[];
}

/**
 * Leaves out of a trace what a bug report shouldn't carry: the user's profile, which is in
 * every new agent session's prompt, and the words of speech Varys ignored, such as talk that
 * wasn't meant for it, a TV, or a question the user said wasn't for Varys. What happened and
 * why stays. `day` is the whole day's trace, where ignored speech is looked for, when `text`
 * is only part of it.
 */
export function shareable(text: string, day: string = text): SharedTrace {
  const { lines, profiles } = leaveOutProfiles(text.split("\n"));
  const phrases = ignoredSpeech(day);
  const used = new Set<Phrase>();
  const shown = lines.map((line) => leaveOutWords(line, phrases, used));
  return { text: shown.join("\n"), profiles, ignored: used.size };
}

function leaveOutProfiles(lines: string[]): { lines: string[]; profiles: number } {
  const kept: string[] = [];
  let profiles = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const indent = profileStart.exec(line)?.[1];
    if (indent === undefined) {
      kept.push(line);
      continue;
    }
    // To its closing tag, or to the next entry if that was cut off. A blank line inside it
    // may have lost its indent.
    let end = index + 1;
    while (end < lines.length) {
      const next = lines[end] ?? "";
      if (profileEnd.test(next) || (next.trim() !== "" && !next.startsWith(indent))) break;
      end++;
    }
    const count = end - index - 1;
    kept.push(
      line,
      `${indent}(your profile, ${count} ${count === 1 ? "line" : "lines"}, left out)`,
    );
    profiles++;
    if (profileEnd.test(lines[end] ?? "")) kept.push(lines[end] ?? "");
    else end--;
    index = end;
  }
  return { lines: kept, profiles };
}

const evenSpacing = (text: string) => text.replace(/\s+/g, " ").trim();

/** What Varys heard and ignored, from what the trace says it did with it. */
function ignoredSpeech(day: string): Phrases {
  const whole = new Map<string, Phrase>();
  const anywhere: Phrase[] = [];
  const add = (heard: string) => {
    const words = evenSpacing(heard);
    const count = wordCount(words);
    if (count === 0 || whole.has(words)) return;
    const phrase: Phrase = { words, placeholder: `[${count} ${count === 1 ? "word" : "words"}]` };
    whole.set(words, phrase);
    // One or two words, e.g. "okay great", could also be in an answer: only whole ones go.
    if (count < 3) return;
    const each = words.split(" ");
    const escaped = each.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    phrase.anywhere = {
      pattern: new RegExp(escaped.join("\\s*"), "g"),
      anchor: each.reduce((longest, word) => (word.length > longest.length ? word : longest)),
    };
    anywhere.push(phrase);
  };
  let asked: string | undefined;
  for (const line of day.split("\n")) {
    if (!answeredAQuestion.test(line)) {
      for (const pattern of letGo) add(pattern.exec(line)?.[2] ?? "");
    }
    for (const pattern of askedAbout) asked = pattern.exec(line)?.[1] ?? asked;
    if (forVarys.test(line)) asked = undefined;
    if (asked !== undefined && notForVarys.test(line)) {
      add(asked);
      asked = undefined;
    }
  }
  return { whole, anywhere };
}

/**
 * Speech is quoted in the trace, or on its own indented line as in an agent's prompt: an
 * ignored phrase is left out there, and anywhere when it is long enough to be unmistakable.
 */
function leaveOutWords(line: string, phrases: Phrases, used: Set<Phrase>): string {
  if (phrases.whole.size === 0) return line;
  /** The placeholder when `text` is all one phrase. */
  const whole = (text: string) => {
    const phrase = phrases.whole.get(evenSpacing(text));
    if (phrase === undefined) return text;
    used.add(phrase);
    return phrase.placeholder;
  };
  let shown = line;
  if (!answeredAQuestion.test(line)) {
    // A line that lets words go: its own words, even when they hold a quote.
    for (const pattern of letGo) {
      shown = shown.replace(pattern, (_, before: string, words: string, after: string) => {
        return `${before}${whole(words)}${after}`;
      });
    }
  }
  for (const phrase of phrases.anywhere) {
    if (phrase.anywhere === undefined || !shown.includes(phrase.anywhere.anchor)) continue;
    const left = shown.replace(phrase.anywhere.pattern, phrase.placeholder);
    if (left !== shown) used.add(phrase);
    shown = left;
  }
  const indent = /^\s+/.exec(shown)?.[0];
  if (indent !== undefined) shown = indent + whole(shown.slice(indent.length));
  return shown.replace(/"([^"\n]*)"/g, (_, quoted: string) => `"${whole(quoted)}"`);
}

export async function readTrace(dir: string, date: Date): Promise<string | undefined> {
  try {
    return await readFile(traceFilePath(dir, date), "utf8");
  } catch {
    return undefined;
  }
}
