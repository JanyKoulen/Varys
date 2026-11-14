import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { writePrivateFile } from "../../core/files.js";
import type { AudioChunk, AudioStream, TextToSpeech } from "../../core/providers.js";
import { pcm16FromBytes, pcm16ToBytes } from "../audio.js";
import { endedQuietly } from "./streamed.js";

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
  /**
   * Where sentences are kept between runs, so they play at once from the first time each
   * day too, without asking the cloud voice again.
   */
  store?: SpeechStore;
}

/** Sentences kept on disk, by key. Nothing here ever fails: a miss is said the slow way. */
export interface SpeechStore {
  read(key: string): Promise<AudioChunk[] | undefined>;
  write(key: string, chunks: readonly AudioChunk[]): Promise<void>;
}

/** Played from disk in pieces this long, like audio coming from the cloud voice. */
const pieceSeconds = 0.2;
/** A kept sentence's file starts with its sample rate and channel count, 4 bytes each. */
const headerBytes = 8;

/**
 * A folder of sentences, one file each, named after a hash of the voice and the words, so a
 * change of voice or of its instructions starts afresh. The least recently said go first. Each
 * file is little-endian: the sample rate and channel count as 32-bit numbers, then PCM16. It is
 * written whole and then renamed into place, so a Varys stopped partway never leaves half a
 * sentence to be played from then on.
 */
export function createSpeechStore(
  dir: string,
  options: {
    /** The voice: model, voice and instructions. A sentence is only kept for the same one. */
    voice: string;
    maxFiles?: number;
  },
): SpeechStore {
  const maxFiles = options.maxFiles ?? 400;
  const fileOf = (key: string) =>
    join(
      dir,
      `${createHash("sha256").update(`${options.voice}\n${key}`).digest("hex").slice(0, 32)}.pcm`,
    );

  const prune = async () => {
    const names = (await readdir(dir)).filter((name) => name.endsWith(".pcm"));
    if (names.length <= maxFiles) return;
    const dated = await Promise.all(
      names.map(async (name) => ({ name, at: (await stat(join(dir, name))).mtimeMs })),
    );
    dated.sort((a, b) => a.at - b.at);
    for (const { name } of dated.slice(0, dated.length - maxFiles)) {
      await rm(join(dir, name), { force: true });
    }
  };

  return {
    async read(key) {
      try {
        const file = fileOf(key);
        const bytes = await readFile(file);
        if (bytes.byteLength < headerBytes || (bytes.byteLength - headerBytes) % 2 !== 0) {
          return undefined;
        }
        const sampleRate = bytes.readUInt32LE(0);
        const channels = bytes.readUInt32LE(4);
        if (sampleRate === 0 || channels === 0) return undefined;
        const all = pcm16FromBytes(bytes.subarray(headerBytes));
        const piece = Math.max(channels, Math.round(sampleRate * pieceSeconds) * channels);
        const chunks: AudioChunk[] = [];
        for (let at = 0; at < all.length; at += piece) {
          chunks.push({ samples: all.slice(at, at + piece), sampleRate, channels });
        }
        // Said again: it is the last to go.
        const now = new Date();
        void utimes(file, now, now).catch(() => {});
        return chunks.length === 0 ? undefined : chunks;
      } catch {
        return undefined;
      }
    },
    async write(key, chunks) {
      const first = chunks[0];
      if (first === undefined) return;
      if (chunks.some((c) => c.sampleRate !== first.sampleRate || c.channels !== first.channels)) {
        return;
      }
      const total = chunks.reduce((sum, chunk) => sum + chunk.samples.length, 0);
      const bytes = Buffer.alloc(headerBytes + total * 2);
      bytes.writeUInt32LE(first.sampleRate, 0);
      bytes.writeUInt32LE(first.channels, 4);
      let offset = headerBytes;
      for (const chunk of chunks) {
        bytes.set(pcm16ToBytes(chunk.samples), offset);
        offset += chunk.samples.length * 2;
      }
      try {
        await mkdir(dir, { recursive: true });
        await writePrivateFile(fileOf(key), bytes);
        await prune();
      } catch {
        // Kept for this run only.
      }
    },
  };
}

/** What Varys and its live voice say most, from its logs. */
export const commonPhrases: readonly string[] = [
  "Okay.",
  "On it.",
  "I'm on it.",
  "Checking.",
  "Checking that.",
  "Okay, checking.",
  "Sure.",
  "Sure, on it.",
  "Yeah.",
  "Yes.",
  "Yep.",
  "Mhm.",
  "Got it.",
  "Right, got it.",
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
    const known = kept.get(key) ?? (await options.store?.read(key));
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
      // Only a sentence said whole is kept: not one cut short, stopped, or whose download went
      // quiet before its end, which may lack its last words.
      if (signal?.aborted !== true && chunks.length > 0 && !endedQuietly(stream)) {
        keep(key, chunks);
        void options.store?.write(key, chunks);
      }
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
