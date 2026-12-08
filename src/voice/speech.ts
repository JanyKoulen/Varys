import type { AudioChunk, AudioStream } from "../core/providers.js";
import { createAsyncQueue } from "./async-queue.js";
import { createSentenceSplitter, endsClearly } from "./sentences.js";
import type { PacedSentence, SpeechPace } from "./speech-pace.js";

/**
 * Something Varys is saying, fed as it is written. Each sentence is synthesized as soon as it
 * is complete, and the one before is playing or done, and plays right after the one before,
 * as one stream, so the first words are heard while the rest is still being written.
 */
export interface Speech {
  /** Adds the next piece of text. */
  write(text: string): void;
  /**
   * No more text follows. `whole`, the full text when it is known, fills in whatever was not
   * written, e.g. from an agent that only gives its answer at the end.
   */
  end(whole?: string): void;
  /** Stops at once: nothing more is synthesized or played. */
  stop(): void;
  readonly stopped: boolean;
  /** Resolves once everything has played, or as soon as it is stopped. */
  readonly done: Promise<void>;
  /** The text handed to the voice so far, sentence by sentence. */
  said(): string;
  /** When each step first happened, to see where time goes before Varys is heard. */
  marks(): SpeechMarks;
}

/** Times in milliseconds, from the speech's clock. */
export interface SpeechMarks {
  /** The first text was written. */
  text?: number;
  /** The first sentence was complete and went to the voice. */
  sentence?: number;
  /** The first audio went to the speaker. */
  audio?: number;
}

/**
 * How a speech takes its turn on a device: `queued: false` plays at once, for a caller that
 * already has the device's turn; `idleMs` and `leadIn` as in `SpeechOptions`.
 */
export interface SpeechStart {
  queued?: boolean;
  idleMs?: number;
  leadIn?: boolean;
  /**
   * A short reply that would wait longer than this for its turn, behind something else Varys
   * is saying, is dropped: "On it." heard twenty seconds late no longer fits.
   */
  lateAfterMs?: number;
}

export interface SpeechOptions {
  synthesize: (text: string, signal: AbortSignal) => Promise<AudioStream>;
  /**
   * Plays the speech. Called once, when the first sentence is ready; the stream ends after
   * the last sentence, or early once the signal aborts.
   */
  play: (audio: AudioStream, signal: AbortSignal) => Promise<void>;
  /** Told about a sentence that could not be synthesized; the rest still plays. */
  onError?: (error: unknown) => void;
  /** Text that ends like a sentence is said after the writer pauses this long. */
  pauseMs?: number;
  /**
   * Text that ends a sentence beyond doubt, e.g. "On it." or "Ready?", is said after this
   * short a pause: more text could only start a new sentence.
   */
  sentenceEndMs?: number;
  /**
   * Text that doesn't end like a sentence, e.g. "On it" with no full stop, is said anyway once
   * nothing more has been written for this long. Unset, it waits for the end: right for a writer
   * that may pause mid-sentence, like an agent between steps.
   */
  idleMs?: number;
  /**
   * A reply that opens with "Sure," or "Got it," says that on its own at once, while the rest
   * is written: right for a writer much faster than speech, like an agent. On by default.
   */
  leadIn?: boolean;
  /** About a minute of speech: anything after this is not said. */
  maxChars?: number;
  /**
   * How fast the voice makes speech, shared by everything it says: with it, a reply starts
   * once the sentences after the first will be made in time, not with a break partway through.
   */
  pace?: SpeechPace;
  now?: () => number;
}

/** A sentence's audio, wrapped so the queue hands on the promise rather than awaiting it. */
interface Sentence {
  audio: Promise<AudioStream>;
}

/**
 * Sentences being made at once. The next is made while the one before is still being made or
 * playing, and a cloud voice that limits requests at once (ElevenLabs allows a few) never turns
 * one away. A sentence's turn ends once all its audio is in, not once it has played, so a voice
 * slower than speech keeps making the sentences after it.
 */
const synthesizedAtOnce = 2;

/** A reply waits at most this long to start, however slow the voice has been. */
const maxHoldMs = 3000;

/** Seconds of audio in a chunk. */
const secondsOf = (chunk: AudioChunk) =>
  chunk.samples.length / Math.max(1, chunk.channels) / Math.max(1, chunk.sampleRate);

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

/** What `whole` adds to `written`, or "" if `whole` doesn't start with it. */
export function remainder(written: string, whole: string): string {
  const before = collapse(written);
  const after = collapse(whole);
  if (before === "") return after;
  return after.startsWith(before) ? after.slice(before.length) : "";
}

export function createSpeech(options: SpeechOptions): Speech {
  const pauseMs = options.pauseMs ?? 600;
  const sentenceEndMs = options.sentenceEndMs ?? 150;
  const maxChars = options.maxChars ?? 1200;
  const leadIn = options.leadIn ?? true;
  const now = options.now ?? Date.now;
  const marks: SpeechMarks = {};
  const splitter = createSentenceSplitter();
  const sentences = createAsyncQueue<Sentence>();
  const abort = new AbortController();
  let written = "";
  let said = "";
  let ended = false;
  let started = false;
  let pause: ReturnType<typeof setTimeout> | undefined;
  /** Sentences waiting for their turn to be synthesized, each one's start. */
  const waiting: Array<() => void> = [];
  let synthesizing = 0;
  /** Every sentence so far, for the pace; and a wake for whoever waits on one to change. */
  const paced: PacedSentence[] = [];
  let changed = () => {};
  const change = () => changed();
  let finish = () => {};
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });

  const synthesizeWaiting = () => {
    while (synthesizing < synthesizedAtOnce && !abort.signal.aborted) {
      const start = waiting.shift();
      if (start === undefined) return;
      synthesizing++;
      start();
    }
  };

  async function* sentenceAudio(sentence: Sentence): AsyncGenerator<AudioChunk> {
    let stream: AudioStream;
    try {
      stream = await sentence.audio;
    } catch (error) {
      if (!abort.signal.aborted) options.onError?.(error);
      return;
    }
    try {
      for await (const chunk of stream) {
        if (abort.signal.aborted) return;
        yield chunk;
      }
    } catch (error) {
      if (!abort.signal.aborted) options.onError?.(error);
    }
  }

  /**
   * Reads a sentence's audio as soon as the voice makes it, whether or not it is playing yet,
   * so the pace sees how fast the voice is.
   */
  async function track(
    made: Promise<AudioStream>,
    sentence: PacedSentence,
    before?: PacedSentence,
  ): Promise<AudioStream> {
    let released = false;
    // This sentence is made: the next one waiting starts.
    const release = () => {
      if (released) return;
      released = true;
      synthesizing--;
      synthesizeWaiting();
    };
    // A sentence the voice fails on counts as in, with nothing to wait for.
    const failed = () => {
      sentence.firstAt ??= now();
      sentence.doneAt = now();
      change();
      release();
    };
    let stream: AudioStream;
    try {
      stream = await made;
    } catch (error) {
      failed();
      throw error;
    }
    const queue = createAsyncQueue<AudioChunk>();
    void (async () => {
      try {
        for await (const chunk of stream) {
          sentence.firstAt ??= now();
          sentence.seconds += secondsOf(chunk);
          queue.push(chunk);
          change();
        }
        sentence.doneAt = now();
        if (sentence.firstAt !== undefined && sentence.askedAt !== undefined) {
          // A voice that makes one sentence at a time starts on this one when the one before is done.
          const from = Math.max(sentence.askedAt, before?.doneAt ?? sentence.askedAt);
          options.pace?.learn(sentence.chars, sentence.seconds, sentence.firstAt - from);
        }
        queue.end();
        change();
        release();
      } catch (error) {
        failed();
        queue.fail(error);
      }
    })();
    return queue;
  }

  /** Holds the first audio until the sentences known after it will be in by their turn. */
  async function hold(): Promise<void> {
    const pace = options.pace;
    if (pace === undefined) return;
    const until = now() + maxHoldMs;
    for (;;) {
      const at = Math.min(pace.startAt(paced, now()), until);
      if (at <= now() || abort.signal.aborted) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        changed = resolve;
        timer = setTimeout(resolve, at - now());
        abort.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      clearTimeout(timer);
      changed = () => {};
    }
  }

  async function* audio(): AsyncGenerator<AudioChunk> {
    let first = true;
    for await (const sentence of sentences) {
      if (abort.signal.aborted) return;
      if (first) {
        first = false;
        const chunks = sentenceAudio(sentence);
        const opening = await chunks.next();
        if (opening.done === true) continue;
        await hold();
        if (abort.signal.aborted) return;
        marks.audio ??= now();
        yield opening.value;
        yield* chunks;
        continue;
      }
      for await (const chunk of sentenceAudio(sentence)) {
        marks.audio ??= now();
        yield chunk;
      }
    }
  }

  const say = (texts: string[]) => {
    for (const text of texts) {
      if (abort.signal.aborted || said.length >= maxChars) return;
      const room = maxChars - said.length;
      // Cut at a word, so the last sentence doesn't end halfway through one.
      const cut = text.slice(0, room + 1).replace(/\s*\S*$/, "");
      const sentence = text.length <= room ? text : `${cut}…`;
      said = said === "" ? sentence : `${said} ${sentence}`;
      marks.sentence ??= now();
      const pacedSentence: PacedSentence = { chars: sentence.length, seconds: 0 };
      const before = paced.at(-1);
      paced.push(pacedSentence);
      change();
      const synthesis = new Promise<AudioStream>((resolve, reject) => {
        waiting.push(() => {
          try {
            pacedSentence.askedAt = now();
            resolve(track(options.synthesize(sentence, abort.signal), pacedSentence, before));
          } catch (error) {
            reject(error);
          }
        });
      });
      synthesis.catch(() => {});
      sentences.push({ audio: synthesis });
      synthesizeWaiting();
      if (!started) {
        started = true;
        options.play(audio(), abort.signal).then(finish, finish);
      }
    }
  };

  const close = () => {
    clearTimeout(pause);
    sentences.end();
    if (!started) finish();
  };

  return {
    write(text) {
      if (ended || abort.signal.aborted || text === "") return;
      marks.text ??= now();
      written += text;
      // Text written as it comes may open with "Sure,": that is said at once.
      say(splitter.push(text, leadIn));
      clearTimeout(pause);
      const wait = endsClearly(written) ? sentenceEndMs : pauseMs;
      pause = setTimeout(() => {
        say(splitter.pause());
        const idleMs = options.idleMs;
        if (idleMs === undefined) return;
        pause = setTimeout(() => say(splitter.flush()), Math.max(0, idleMs - wait));
      }, wait);
    },
    end(whole) {
      if (ended) return;
      if (whole !== undefined && !abort.signal.aborted) {
        if (whole.trim() !== "") marks.text ??= now();
        const rest = remainder(written, whole);
        written += rest;
        say(splitter.push(rest === "" ? "" : ` ${rest}`));
      }
      ended = true;
      if (!abort.signal.aborted) say(splitter.flush());
      close();
    },
    stop() {
      if (abort.signal.aborted) return;
      ended = true;
      abort.abort();
      close();
      finish();
    },
    get stopped() {
      return abort.signal.aborted;
    },
    done,
    said: () => said,
    marks: () => ({ ...marks }),
  };
}

/** Speech that goes nowhere, for while Varys is still starting. */
export function unheardSpeech(): Speech {
  return createSpeech({
    synthesize: async () => (async function* () {})(),
    play: async () => {},
  });
}
