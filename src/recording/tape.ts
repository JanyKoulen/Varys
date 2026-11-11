// A tape is what one run of `varys start` heard and what the live voice sent, with when, so a
// conversation can be played again in the tests. It holds what the microphone picked up as
// stretches of speech (never the audio), the words speech-to-text made of them, every event to
// and from the live voice with its audio left out, and where Varys sent the user's words.
//
// One JSON object per line. `t` is milliseconds since the tape started. Lines are written as
// things end, so a stretch of speech comes after events that happened while it went on: read
// a tape with `parseTape`, which puts them in order.

export const tapeVersion = 1;

/** The first line: what the run started with. */
export interface TapeStart {
  t: 0;
  kind: "tape";
  v: number;
  /** When the tape started, as an ISO date. */
  at: string;
  /** What Varys calls the user. */
  user?: string;
  /** Seconds a conversation stays open after Varys last answered. */
  quietSeconds?: number;
  /** Whether Varys knew the user's voice: "known", "learning", or "off" without the check. */
  voice?: "known" | "learning" | "off";
  /** Devices by id, with the name Varys showed for each. */
  devices?: Array<{ id: string; name: string }>;
  /**
   * Projects the user names, for a tape written by hand; never recorded. A replay gives each
   * a folder of its own, as it does each project Claude hands on to.
   */
  projects?: Array<{ name: string }>;
  /** What the tape shows, for a tape written by hand. */
  note?: string;
}

/**
 * A stretch of speech a device's microphone heard, from `t` for `ms`, as the speech detector
 * told it, loudest at `db`. A tape written by hand may give the words said in it.
 */
export interface TapeSpeech {
  t: number;
  kind: "speech";
  device: string;
  ms: number;
  db: number;
  text?: string;
  /** Whose voice it was, for a tape written by hand: the user's or someone else's. */
  who?: "user" | "other";
}

/** How much a stretch of speech sounded like the user's voice, from 0 to 1. */
export interface TapeVoice {
  t: number;
  kind: "voice";
  score: number;
}

/** The wake word was heard. */
export interface TapeWake {
  t: number;
  kind: "wake";
  device: string;
}

/** Varys's own speech-to-text made `text` of the `ms` of audio that ended about at `t`. */
export interface TapeTranscribed {
  t: number;
  kind: "transcribed";
  ms: number;
  text: string;
}

/**
 * An event to (`sent`) or from (`got`) the live voice, in its own protocol, in the `session`-th
 * session of the run, counted from 1. Audio is left out: an audio event carries only `ms`, how
 * long the audio was, and runs of audio events are joined into one.
 */
export interface TapeLive {
  t: number;
  kind: "live";
  session: number;
  dir: "sent" | "got";
  event: Record<string, unknown>;
}

/** Where Varys sent words the user said: its own reply, Claude, or stopping the task. */
export interface TapeRouted {
  t: number;
  kind: "routed";
  words: string;
  to: "say" | "answer" | "stop";
  /** Varys's own reply, for `say`. */
  say?: string;
}

/**
 * Claude's answer to words routed at `t`: its first words after `firstMs`, all of it after
 * `ms`, or called off.
 */
export interface TapeAnswer {
  t: number;
  kind: "answer";
  words: string;
  firstMs?: number;
  ms: number;
  text: string;
  cancelled: boolean;
}

/**
 * Claude handed a request on to a project, as the `handoff` tool does: to its running chat
 * with `sameChat`. A tape written by hand may say how long the project took and what it said.
 */
export interface TapeHandOff {
  t: number;
  kind: "handoff";
  project: string;
  request: string;
  sameChat: boolean;
  answer?: { ms: number; text: string };
}

export type TapeEntry =
  | TapeStart
  | TapeSpeech
  | TapeVoice
  | TapeWake
  | TapeTranscribed
  | TapeLive
  | TapeRouted
  | TapeAnswer
  | TapeHandOff;

export interface Tape {
  start: TapeStart;
  /** Everything after the first line, in time order. */
  entries: TapeEntry[];
  /** Lines that couldn't be read, by line number, e.g. one cut short when Varys stopped. */
  skipped: number[];
}

/** Event types whose payload is audio, which a tape replaces with how long it was. */
export const audioEvents = new Set(["session.input_audio.append", "session.output_audio.delta"]);

/** One line of a tape. */
export function tapeLine(entry: TapeEntry): string {
  return JSON.stringify(entry);
}

/** Reads a tape. Throws when its first line isn't a tape's. */
export function parseTape(text: string): Tape {
  const lines = text.split("\n");
  const entries: TapeEntry[] = [];
  const skipped: number[] = [];
  let start: TapeStart | undefined;
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "" || line.trimStart().startsWith("//")) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      skipped.push(index + 1);
      continue;
    }
    if (!isEntry(value)) {
      skipped.push(index + 1);
      continue;
    }
    if (value.kind === "tape") {
      if (start !== undefined) throw new Error(`line ${index + 1}: a second tape header`);
      if (value.v > tapeVersion) {
        throw new Error(`the tape is version ${value.v}; this Varys reads up to ${tapeVersion}`);
      }
      start = value;
      continue;
    }
    if (start === undefined) throw new Error("not a Varys tape: the first line isn't its header");
    entries.push(value);
  }
  if (start === undefined) throw new Error("not a Varys tape: it is empty");
  // Stable: what happened at the same moment stays in the order it was written.
  entries.sort((a, b) => a.t - b.t);
  return { start, entries, skipped };
}

/** When the last thing on the tape ended. */
export function tapeEnd(tape: Tape): number {
  let end = 0;
  for (const entry of tape.entries) {
    const ms = entry.kind === "speech" ? entry.ms : entry.kind === "answer" ? entry.ms : 0;
    end = Math.max(end, entry.t + ms);
  }
  return end;
}

function isEntry(value: unknown): value is TapeEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.t !== "number" || !Number.isFinite(entry.t)) return false;
  switch (entry.kind) {
    case "tape":
      return typeof entry.v === "number" && typeof entry.at === "string";
    case "speech":
      return (
        typeof entry.device === "string" &&
        typeof entry.ms === "number" &&
        typeof entry.db === "number"
      );
    case "voice":
      return typeof entry.score === "number";
    case "wake":
      return typeof entry.device === "string";
    case "transcribed":
      return typeof entry.ms === "number" && typeof entry.text === "string";
    case "live":
      return (
        typeof entry.session === "number" &&
        (entry.dir === "sent" || entry.dir === "got") &&
        typeof entry.event === "object" &&
        entry.event !== null &&
        typeof (entry.event as Record<string, unknown>).type === "string"
      );
    case "routed":
      return (
        typeof entry.words === "string" &&
        (entry.to === "say" || entry.to === "answer" || entry.to === "stop")
      );
    case "answer":
      return (
        typeof entry.words === "string" &&
        typeof entry.ms === "number" &&
        typeof entry.text === "string" &&
        typeof entry.cancelled === "boolean"
      );
    case "handoff":
      return (
        typeof entry.project === "string" &&
        typeof entry.request === "string" &&
        typeof entry.sameChat === "boolean"
      );
    default:
      return false;
  }
}
