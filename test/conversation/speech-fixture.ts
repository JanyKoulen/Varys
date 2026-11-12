import type { Speech, SpeechMarks } from "../../src/voice/speech.js";

/** Something Varys says in a test, which the test plays and finishes when it wants. */
export interface FakeSpeech extends Speech {
  /** Everything written to it so far. */
  readonly text: string;
  /** It was told no more text follows. */
  readonly ended: boolean;
  /** Its first sound goes to the speaker. */
  play(): void;
  /** All of it has played. */
  finish(): void;
}

/**
 * A speech that only keeps its text. It is done once the test finishes it, or once it ends if
 * `doneOnEnd`, as a speech that plays at once would be.
 */
export function fakeSpeech(options: { now?: () => number; doneOnEnd?: boolean } = {}): FakeSpeech {
  const now = options.now ?? Date.now;
  let text = "";
  let ended = false;
  let stopped = false;
  const marks: SpeechMarks = {};
  let resolve = () => {};
  const done = new Promise<void>((finish) => {
    resolve = finish;
  });
  const speech: FakeSpeech = {
    get text() {
      return text;
    },
    get ended() {
      return ended;
    },
    get stopped() {
      return stopped;
    },
    write(piece) {
      if (stopped) return;
      marks.text ??= now();
      text += piece;
    },
    end(whole) {
      if (stopped) return;
      if (whole !== undefined) text = whole;
      ended = true;
      if (options.doneOnEnd === true) resolve();
    },
    stop() {
      stopped = true;
      resolve();
    },
    done,
    said: () => text,
    marks: () => ({ ...marks }),
    play() {
      marks.audio ??= now();
    },
    finish() {
      resolve();
    },
  };
  return speech;
}
