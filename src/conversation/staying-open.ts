// How long a conversation stays open without the wake word, and when it closes by itself: after
// a quiet spell with nothing being worked on, sooner once it has run long, and at a hard limit
// that still lets Claude finish what it is doing.

/** How long past its hard limit a conversation stays open for Claude: as long as a request can run. */
export const limitGraceMs = 5 * 60_000;
/**
 * The pause that closes a conversation past `maxMs`, unless Claude just asked a question: long
 * enough for the user to answer what Varys said, short enough not to stay open for nothing.
 */
export const windDownQuietMs = 30_000;
/**
 * How long past the quiet time the user's speech can hold a conversation open while Varys
 * doesn't answer it, e.g. a song playing in the room.
 */
export const unansweredMs = 60_000;

/** What restarts the quiet time. */
export type Restart =
  /** Varys answered: the quiet time starts again in full. */
  | "answered"
  /** The user spoke: it starts again, but only for so long without Varys answering. */
  | "heard"
  /** Something is being handed on: as "heard", and nothing closes until it is done. */
  | "busy";

export interface StayingOpenParts {
  /** It stays open this long after Varys last answered, while nothing is being worked on. */
  quietMs: number;
  /** How long it runs before it closes at the next pause. */
  maxMs: number;
  /** How long it runs at most, however lively. */
  hardMaxMs: number;
  /** Claude's last answer asked the user something: it gets the usual time for an answer. */
  claudeAsked: () => boolean;
  /** Varys is saying something on the device: a pause starts once it is done. */
  speaking: () => boolean;
  /** Claude is working on, or saying, an answer. */
  working: () => boolean;
  /** When the user's words last came in. */
  lastHeardAt: () => number | undefined;
  /** Closes it now, with the closing tone: Varys decided the user is done. */
  close: (reason: string) => void;
  /** Closes it once Varys and Claude are done. */
  closeWhenDone: (reason: string) => void;
  /** Says Varys's own words to the user. */
  tell: (text: string) => void;
  /** In the log with transcripts shown, otherwise only in the trace, timed. */
  step: (line: string) => void;
  now: () => number;
}

/**
 * Keeps a conversation open while the user and Varys are talking and while something is being
 * worked on, and closes it by itself once they are done.
 */
export interface StayingOpen {
  /** Starts the quiet time again, for `why`. */
  restart(why?: Restart): void;
  /**
   * Holds it open while something is handed on, answered or asked, until the returned function
   * is called, with what that came to. Calling it again does nothing.
   */
  hold(why?: Restart): (why?: Restart) => void;
  /** Something holds it open. */
  readonly held: boolean;
  /**
   * A shorter quiet time for now, e.g. while Varys waits for the answer to "Was that for me?",
   * and why it closes if nobody speaks; `undefined` goes back to the usual one.
   */
  shorten(quiet: { ms: number; reason: string } | undefined): void;
  /** The conversation has ended: no timer is left, and nothing restarts one. */
  stop(): void;
}

const minutes = (ms: number) => Math.round(ms / 60_000);
const seconds = (ms: number) => Math.round(ms / 1000);

export function createStayingOpen(parts: StayingOpenParts): StayingOpen {
  const { now, step } = parts;
  let stopped = false;
  /** The quiet time in place of the usual one, and why it closes once it passes. */
  let shortened: { ms: number; reason: string } | undefined;
  /** When Varys last spoke or worked for the user: what was heard after it is unanswered. */
  let answeredAt = now();
  /** Past `maxMs`: it closes at the next pause instead of after the whole quiet time. */
  let windingDown = false;
  /** Hand-offs, answers and questions in progress; it stays open while there are any. */
  let holds = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;

  const quietTime = () => {
    const usual = shortened?.ms ?? parts.quietMs;
    // Past the time limit it closes at the next pause, but a question Claude asked gets the
    // usual time for an answer.
    return windingDown && !parts.claudeAsked() ? Math.min(usual, windDownQuietMs) : usual;
  };

  /** Closes it now that the quiet time has passed. */
  const quietPassed = (quiet: number) => {
    if (shortened !== undefined) {
      parts.close(shortened.reason);
      return;
    }
    if (windingDown) {
      // A long story can take longer to say than the pause: the pause starts once it ends.
      if (parts.speaking()) {
        restart();
        return;
      }
      parts.close(
        `it went quiet for ${seconds(quiet)}s after the ${minutes(parts.maxMs)} minute mark`,
      );
      return;
    }
    const heardAt = parts.lastHeardAt();
    parts.close(
      heardAt !== undefined && now() - heardAt < quiet
        ? `Varys didn't answer what it heard for ${seconds(now() - answeredAt)}s, so it was likely music, TV or other people`
        : `nobody spoke for ${seconds(quiet)}s`,
    );
  };

  /**
   * The user speaking restarts the quiet time too, so a long request with pauses isn't cut off,
   * but only for so long without Varys answering: the microphone also hears music, TV and other
   * people, which Varys stays quiet for, and which Claude may be handed and say nothing to.
   */
  function restart(why: Restart = "answered"): void {
    if (stopped) return;
    const quiet = quietTime();
    let wait = quiet;
    if (why === "answered") {
      answeredAt = now();
    } else {
      const latest = answeredAt + quiet + unansweredMs;
      if (why === "heard" && latest - now() <= 0) return;
      wait = Math.max(0, Math.min(wait, latest - now()));
    }
    clearTimeout(idle);
    idle = undefined;
    if (holds > 0) return;
    idle = setTimeout(() => quietPassed(quiet), wait);
    idle.unref?.();
  }

  // Past `maxMs` it closes at the next pause, so the user isn't cut off in the middle of a
  // sentence or just after Varys asked something.
  const windDown = setTimeout(() => {
    windingDown = true;
    step(`past ${minutes(parts.maxMs)} minutes: the conversation closes at the next pause`);
    if (holds === 0) restart("busy");
  }, parts.maxMs);
  windDown.unref?.();

  const atLimit = `it reached the ${minutes(parts.hardMaxMs)} minute limit`;
  let limit = setTimeout(() => {
    if (!parts.working()) {
      parts.close(atLimit);
      return;
    }
    // The live voice can go, but not with Claude's work: it closes once that is done.
    step("the time limit came while the agent was working, so it waits for it");
    parts.closeWhenDone(atLimit);
    limit = setTimeout(() => {
      if (parts.working()) parts.tell("Sorry, that took too long, so I stopped it.");
      parts.close(`${atLimit}, and the agent was still working`);
    }, limitGraceMs);
    limit.unref?.();
  }, parts.hardMaxMs);
  limit.unref?.();

  restart();

  return {
    restart,
    hold(why = "busy") {
      holds += 1;
      restart(why);
      let released = false;
      return (after = "answered") => {
        if (released) return;
        released = true;
        holds -= 1;
        restart(after);
      };
    },
    get held() {
      return holds > 0;
    },
    shorten(quiet) {
      shortened = quiet;
    },
    stop() {
      stopped = true;
      clearTimeout(idle);
      clearTimeout(windDown);
      clearTimeout(limit);
    },
  };
}
