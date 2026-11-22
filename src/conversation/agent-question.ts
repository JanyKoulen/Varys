import type { HeardUser } from "../voice/hearing.js";
import type { Speech } from "../voice/speech.js";
import type { LiveTranscript } from "./live-voice-parts.js";

/** How long Varys may take to finish what it is saying before it asks. */
export const maxSayMs = 60_000;
/** How often Varys checks whether it has stopped talking: the speaker only says so when asked. */
const pollMs = 100;
/** An answer is complete once the user stops for this long, if the live voice hasn't replied. */
const answerPauseMs = 1500;

export interface QuestionParts {
  question: string;
  signal: AbortSignal;
  /** The conversation is still open. */
  open: () => boolean;
  /** Varys is saying something on the device. */
  speaking: () => boolean;
  /** Says the question now, in Varys's one voice: the asker already has the device's turn. */
  say: (text: string) => Speech;
  /** The question has been said, so the time to answer starts. */
  asked?: () => void;
  /** What the live voice writes down as the user and it talk. */
  onTranscript: (handler: (update: LiveTranscript) => void) => () => void;
  /** Resolves once the conversation has ended. */
  ended: Promise<void>;
  /**
   * Whether the user said words that came in at a moment, or a TV or someone else did; undefined
   * where nothing tells voices apart.
   */
  saidByUser: (wordsAt: number) => HeardUser | undefined;
  /** In the log with transcripts shown, otherwise only in the trace. */
  detail: (line: string) => void;
  now: () => number;
}

/**
 * Asks an agent's question in an open conversation, which already hears the user well, and
 * resolves with their answer. Varys finishes what it is saying first, so words said meanwhile
 * aren't taken for the answer. Resolves with "" if the conversation ends or the signal aborts
 * first, and with undefined if Varys never stopped talking, so the question can be asked
 * another way.
 */
export async function askInConversation(parts: QuestionParts): Promise<string | undefined> {
  for (let waited = 0; ; waited += pollMs) {
    if (!parts.open() || parts.signal.aborted) return "";
    if (!parts.speaking()) {
      // Listening starts with the question, so a quick "yes" isn't missed.
      return hearAnswer(parts, parts.say(parts.question));
    }
    if (waited >= maxSayMs) return undefined;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * The user's answer to the question: what they say once Varys starts saying it, until the live
 * voice replies or they pause. Words from before are about something else; from when it plays,
 * they are the answer, even over its end. A TV saying "yes" doesn't answer for the user.
 */
function hearAnswer(parts: QuestionParts, question: Speech): Promise<string> {
  return new Promise<string>((resolve) => {
    let heard = "";
    let heardAt: number | undefined;
    let asked = false;
    let finished = false;
    let pause: NodeJS.Timeout | undefined;
    const playing = setInterval(() => {
      if (parts.speaking()) asked = true;
    }, pollMs);
    void question.done.then(() => {
      asked = true;
      parts.asked?.();
    });
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(pause);
      clearInterval(playing);
      stop();
      parts.signal.removeEventListener("abort", done);
      const answer = heard.trim();
      const user = answer === "" || heardAt === undefined ? undefined : parts.saidByUser(heardAt);
      if (user?.heard === false) {
        parts.detail(`stayed quiet about "${answer}" as the answer: ${user.why}`);
        resolve("");
        return;
      }
      resolve(answer);
    };
    const stop = parts.onTranscript((update) => {
      if (update.speaker === "assistant") {
        if (heard.trim() !== "") done();
        return;
      }
      if (!asked) return;
      heardAt ??= parts.now();
      heard += update.text;
      clearTimeout(pause);
      pause = setTimeout(done, answerPauseMs);
    });
    parts.signal.addEventListener("abort", done, { once: true });
    void parts.ended.then(done);
  });
}
