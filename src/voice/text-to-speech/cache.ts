import type { AudioChunk, AudioStream, TextToSpeech } from "../../core/providers.js";

/**
 * Varys says a few short things over and over: "On it.", "Okay.", "Was that for me?". Each one
 * used to wait for the cloud voice, often the slowest part of a quick reply. Short sentences are
 * kept once said, so they play at once next time.
 */
export interface CachedTextToSpeech extends TextToSpeech {
  /** Says each of these ahead of time, without playing them, so the first time is quick too. */
  warm(texts: readonly string[]): Promise<void>;
}

export interface SpeechCacheOptions {
  /** Only sentences this short are kept: long ones rarely come back word for word. */
  maxChars?: number;
  /** How many sentences are kept; the least recently said goes first. */
  maxEntries?: number;
}

/** What Varys and its live voice say most, from its logs. */
export const commonPhrases: readonly string[] = [
  "Okay.",
  "On it.",
  "Checking.",
  "Sure.",
  "Yeah.",
  "Got it.",
  "Was that for me?",
  "Okay, talk soon.",
  "Okay, I stopped.",
  // How Claude's answers often open, said on their own while the rest is written.
  "Okay,",
  "Sure,",
  "Got it,",
  "Done,",
  "Yeah,",
];

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

export function withSpeechCache(
  voice: TextToSpeech,
  options: SpeechCacheOptions = {},
): CachedTextToSpeech {
  const maxChars = options.maxChars ?? 40;
  const maxEntries = options.maxEntries ?? 200;
  const kept = new Map<string, AudioChunk[]>();

  const keyOf = (text: string, name: string | undefined) => `${name ?? ""}\n${collapse(text)}`;

  const keep = (key: string, chunks: AudioChunk[]) => {
    kept.delete(key);
    kept.set(key, chunks);
    while (kept.size > maxEntries) {
      const oldest = kept.keys().next().value;
      if (oldest === undefined) break;
      kept.delete(oldest);
    }
  };

  const synthesize: TextToSpeech["synthesize"] = async (text, name, signal) => {
    if (collapse(text).length > maxChars) return voice.synthesize(text, name, signal);
    const key = keyOf(text, name);
    const known = kept.get(key);
    if (known !== undefined) {
      // Said again: it moves to the back of the line to go.
      keep(key, known);
      return (async function* () {
        for (const chunk of known) {
          if (signal?.aborted === true) return;
          yield chunk;
        }
      })();
    }
    const stream = await voice.synthesize(text, name, signal);
    return (async function* () {
      const chunks: AudioChunk[] = [];
      for await (const chunk of stream) {
        chunks.push(chunk);
        yield chunk;
      }
      // Only a sentence said whole is kept: not one cut short or stopped.
      if (signal?.aborted !== true && chunks.length > 0) keep(key, chunks);
    })();
  };

  return {
    synthesize,
    async warm(texts) {
      for (const text of texts) {
        if (kept.has(keyOf(text, undefined))) continue;
        try {
          const stream: AudioStream = await synthesize(text);
          for await (const _ of stream) {
            // Read to the end, which keeps it.
          }
        } catch {
          // Said the slow way when it comes up instead.
        }
      }
    },
  };
}
