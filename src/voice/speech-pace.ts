// How fast the voice makes speech, learned from the sentences it made, so a reply starts only
// once it won't run dry partway through. A voice that makes each sentence whole before any of it
// plays, as the voice on this computer does, can fall behind on a busy computer: a short first
// sentence plays, the next isn't made yet, and the user hears a break in the middle of a reply.
// Waiting a moment at the start moves that break to before the first word, where it sounds like
// Varys thinking.

/** A sentence of a reply, as far as it has got. Times in milliseconds, seconds of audio. */
export interface PacedSentence {
  chars: number;
  /** When the voice was asked for it; unset while it waits its turn. */
  askedAt?: number;
  /** When its first audio came. */
  firstAt?: number;
  /** When all its audio was in. */
  doneAt?: number;
  /** Seconds of its audio in so far. */
  seconds: number;
}

export interface SpeechPace {
  /**
   * A sentence was made: `chars` characters gave `seconds` of audio, the first of it
   * `waitMs` after the voice could start on it.
   */
  learn(chars: number, seconds: number, waitMs: number): void;
  /**
   * When a reply whose first sentence is in should start playing, so that every sentence after
   * it known so far is in by its turn; `now` or earlier when it can play at once.
   */
  startAt(sentences: readonly PacedSentence[], now: number): number;
}

/** Seconds of speech per character, until the voice has said something. */
const SECONDS_PER_CHAR = 0.065;
/** How much what was learned before still counts with each new sentence. */
const KEEP = 0.7;
/** A pause this much longer between two sentences isn't heard as a break. */
const SLACK_MS = 250;
/** Sentences this far apart in length are needed to tell the voice's start-up time apart. */
const SPREAD_SECONDS = 0.5;

export function createSpeechPace(): SpeechPace {
  // Decayed sums: characters and seconds, for how long speech is; and seconds against the wait
  // for the first audio, for a straight line through them: a voice takes a moment to start and
  // then some time for each second it makes.
  let chars = 0;
  let spoken = 0;
  let count = 0;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;

  /** Milliseconds to the first audio of a sentence this long; undefined until learned. */
  const waitFor = (seconds: number): number | undefined => {
    if (count === 0 || sumX <= 0) return undefined;
    const meanX = sumX / count;
    const meanY = sumY / count;
    const spread = sumXX / count - meanX * meanX;
    if (spread >= SPREAD_SECONDS * SPREAD_SECONDS) {
      const perSecond = (sumXY / count - meanX * meanY) / spread;
      const startUp = meanY - perSecond * meanX;
      if (perSecond >= 0 && startUp >= 0) return startUp + perSecond * seconds;
    }
    return (meanY / meanX) * seconds;
  };

  return {
    learn(sentenceChars, seconds, waitMs) {
      if (sentenceChars <= 0 || seconds <= 0) return;
      const wait = Math.max(0, waitMs);
      chars = chars * KEEP + sentenceChars;
      spoken = spoken * KEEP + seconds;
      count = count * KEEP + 1;
      sumX = sumX * KEEP + seconds;
      sumY = sumY * KEEP + wait;
      sumXX = sumXX * KEEP + seconds * seconds;
      sumXY = sumXY * KEEP + seconds * wait;
    },
    startAt(sentences, now) {
      if (count === 0 || sentences.length < 2) return now;
      const secondsPerChar = chars > 0 ? spoken / chars : SECONDS_PER_CHAR;
      const secondsOf = (sentence: PacedSentence) =>
        sentence.doneAt === undefined
          ? Math.max(sentence.seconds, sentence.chars * secondsPerChar)
          : sentence.seconds;
      let start = now;
      // When the voice is free to make the next sentence, as it makes them one at a time; a
      // sentence still waiting its turn is asked for then.
      let free = Number.NEGATIVE_INFINITY;
      let offsetMs = 0;
      for (const [index, sentence] of sentences.entries()) {
        const seconds = secondsOf(sentence);
        let firstAt = sentence.firstAt;
        if (firstAt === undefined) {
          // Late already: it comes any moment now.
          const wait = waitFor(seconds) ?? 0;
          firstAt = Math.max(now, Math.max(sentence.askedAt ?? free, free) + wait);
          free = firstAt;
        } else {
          free = Math.max(free, sentence.doneAt ?? now);
        }
        if (index > 0) start = Math.max(start, firstAt - offsetMs - SLACK_MS);
        offsetMs += seconds * 1000;
      }
      return start;
    },
  };
}
