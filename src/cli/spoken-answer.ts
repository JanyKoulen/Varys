import type { Speech } from "../voice/speech.js";
import type { TaskRun } from "./conversation-router.js";
import { createProgressTalk } from "./progress-talk.js";
import { unsaid } from "./turn-rules.js";

export interface SpokenAnswerParts {
  /** Runs Claude on the user's words. */
  run: TaskRun;
  /** Starts saying something on the device, in Varys's one voice, after what is said there. */
  startSpeech: () => Speech;
  /** Varys is talking, or the user may not be done: no line about the work now. */
  busy: () => boolean;
  /** Says a few words about what Claude is doing, while the user waits for its own. */
  fill: (line: string) => void;
  /** Claude's words are about to be said: fillers no longer fit before them. */
  onWords: () => void;
  /** Varys says something itself, e.g. that Claude failed: the live voice keeps quiet. */
  hush: () => void;
  /** Resolves once the user is done talking, or undefined if they are now. */
  userDone: () => Promise<void> | undefined;
  /** Claude is done working, though its answer may still be being said. */
  onWorked: () => void;
  /** In the log with transcripts shown, otherwise only in the trace, timed. */
  detail: (line: string) => void;
  log: (line: string) => void;
  now: () => number;
}

/** Claude working on something the user asked, and saying its answer. */
export interface SpokenAnswer {
  /** Claude is still working on it; once false, only its answer is being said. */
  readonly running: boolean;
  /** Claude's whole answer, once it is done. */
  readonly answer: string | undefined;
  /** Says it now; replaced when the user talks over it while Claude is still working. */
  readonly speech: Speech;
  /** What has been said of it so far ends in a question. */
  asks(): boolean;
  /** Stops Claude and whatever it is saying. */
  stop(): void;
  /**
   * The user talked over it, so what it is saying stops. While Claude still works, what it
   * writes from now on is said after the user's reply, instead of going nowhere; a whole answer
   * that was cut off is returned, so Varys can offer it once it is free.
   */
  talkedOver(): string | undefined;
  /** Resolves with what was said, once all of it was said or it was stopped. */
  readonly done: Promise<string>;
}

/**
 * Runs Claude on the user's words and says its answer as Claude writes it. Until Claude's own
 * words come, a few words about what it is doing fill the wait, unless something already let
 * the user know Varys heard them. Claude's words wait while the user is in the middle of saying
 * something, as a person would wait for them to finish.
 */
export function startSpokenAnswer(parts: SpokenAnswerParts): SpokenAnswer {
  const { detail } = parts;
  const controller = new AbortController();
  let speech = parts.startSpeech();
  let running = true;
  /** Everything Claude has written so far. */
  let written = "";
  /** What was written before the user talked over it: not said again. */
  let skipped = "";
  let answer: string | undefined;
  let started = false;
  const progress = createProgressTalk({
    now: parts.now,
    maxLines: 1,
    speaking: parts.busy,
    say: (line) => {
      if (!started && !controller.signal.aborted) parts.fill(line);
    },
  });
  /** Claude's words wait here while the user is in the middle of saying something. */
  let userTalking: Promise<void> | undefined;
  const say = (step: () => void) => {
    if (userTalking === undefined) step();
    else userTalking = userTalking.then(step);
  };
  /** Claude's answer is ready to be said: nothing else goes before it. */
  const ready = (note?: string) => {
    parts.onWords();
    if (note !== undefined) detail(note);
    parts.hush();
    userTalking = parts.userDone();
  };

  const worked = (async () => {
    try {
      const text = await parts.run(
        (piece) => {
          if (!started && piece.trim() !== "") {
            started = true;
            progress.stop();
            ready("Claude's first words");
          }
          written += piece;
          say(() => speech.write(piece));
        },
        controller.signal,
        (tool, input) => progress.tool(tool, input),
      );
      progress.stop();
      answer = text.trim();
      if (controller.signal.aborted) {
        speech.stop();
        return;
      }
      if (!started && answer !== "") ready();
      // After the user talked over it, only what came since is said, after their reply.
      say(() => speech.end(skipped === "" ? text.trim() : unsaid(skipped, text)));
    } catch (error) {
      progress.stop();
      parts.log(`Claude failed: ${(error as Error).message}`);
      parts.hush();
      say(() =>
        speech.end(speech.said() === "" ? "Sorry, something went wrong there." : undefined),
      );
    } finally {
      running = false;
      parts.onWorked();
    }
  })();

  return {
    get running() {
      return running;
    },
    get answer() {
      return answer;
    },
    get speech() {
      return speech;
    },
    asks: () => speech.said().trim().endsWith("?"),
    stop() {
      controller.abort();
      speech.stop();
    },
    talkedOver() {
      speech.stop();
      if (running) {
        skipped = written;
        speech = parts.startSpeech();
        return undefined;
      }
      return answer === undefined || answer === "" ? undefined : answer;
    },
    done: worked.then(async () => {
      await speech.done;
      return speech.said();
    }),
  };
}
