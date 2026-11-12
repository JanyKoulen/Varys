import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Pcm16Mono16k } from "../core/providers.js";
import { speakerModel } from "./model-catalog.js";
import { installModel, isModelInstalled, modelPath } from "./model-store.js";
import { loadSherpa } from "./sherpa.js";

// Varys learns the user's voice from the times they say "Hey Varys" or call it by name, and
// from then on acts only on speech in that voice: a TV, a podcast or a guest saying something
// that sounds like a request is left alone. A lesson learns it on purpose, in a few seconds of
// the user talking when asked. The voice is kept as a few numbers per sample (a speaker
// embedding), never as audio, in ~/.varys/your-voice.json.

/** Tells the user's voice from other voices, once it has learned it. */
export interface VoiceCheck {
  /** It knows the user's voice well enough to tell. */
  ready(): boolean;
  /** How alike the voice in this speech is to the user's: 1 the same, 0 or less unrelated. */
  score(speech: Pcm16Mono16k[]): number;
  /** This alike or more is the user. */
  readonly threshold: number;
  /** Learns from speech the user said, e.g. "Hey Varys". Says what it did, for the trace. */
  learn(speech: Pcm16Mono16k[]): string;
}

/** Turns speech into a speaker embedding. */
export interface Embedder {
  embed(samples: Float32Array): Float32Array;
}

interface Sample {
  /** Unit length. */
  embedding: number[];
  /** Milliseconds of speech it was learned from. */
  ms: number;
  at: string;
}

interface Stored {
  model: string;
  samples: Sample[];
}

/** The file in Varys's home that keeps what it learned of the user's voice. */
export const voiceFileName = "your-voice.json";

/**
 * How alike (cosine similarity of TitaNet embeddings) speech must be to the learned voice to be
 * the user's. On LibriSpeech, a second or more of a speaker scored 0.5 to 0.85 against a few
 * seconds of their voice, and other speakers mostly under 0.1, at most 0.43. Below a second of
 * speech it gets unreliable, which the hearing allows for.
 */
export const voiceThreshold = 0.4;
/** Less speech than this is too little to learn from; shorter bits are kept until there's more. */
export const learnMinMs = 1500;
/** Samples needed before Varys trusts what it learned. */
export const readySamples = 3;
const readyMs = 4500;
/** In a lesson, longer speech is cut into samples about this long, so talking on counts too. */
const lessonPieceMs = 2500;
/** Kept, newest last; more adds little and an old microphone falls out of it. */
const maxSamples = 20;
const sampleRate = 16_000;

function unit(vector: ArrayLike<number>): number[] {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += (vector[i] ?? 0) ** 2;
  const norm = Math.sqrt(sum) || 1;
  return Array.from(vector, (value) => value / norm);
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
}

function mean(samples: Sample[]): number[] {
  const first = samples[0];
  if (first === undefined) return [];
  const sum = new Array<number>(first.embedding.length).fill(0);
  for (const sample of samples) {
    for (let i = 0; i < sum.length; i++) sum[i] = (sum[i] ?? 0) + (sample.embedding[i] ?? 0);
  }
  return unit(sum);
}

/**
 * Without the sample least like the others, if it isn't alike enough to them: likely someone
 * else. Needs three samples or more to tell which one is odd.
 */
function withoutOddOne(samples: Sample[]): Sample[] {
  if (samples.length < readySamples) return samples;
  let worst = -1;
  let worstScore = Number.POSITIVE_INFINITY;
  samples.forEach((sample, index) => {
    const score = dot(mean(samples.filter((_, other) => other !== index)), sample.embedding);
    if (score < worstScore) {
      worst = index;
      worstScore = score;
    }
  });
  return worstScore < voiceThreshold ? samples.filter((_, index) => index !== worst) : samples;
}

/** Enough samples, and enough speech in them, to trust. */
const enough = (samples: Sample[]) =>
  samples.length >= readySamples && samples.reduce((sum, sample) => sum + sample.ms, 0) >= readyMs;

/** Speech cut into pieces of about `pieceMs` or longer; one piece if it is shorter. */
function pieces(speech: Pcm16Mono16k[], pieceMs: number): Pcm16Mono16k[][] {
  const all = new Int16Array(speech.reduce((sum, piece) => sum + piece.length, 0));
  let offset = 0;
  for (const piece of speech) {
    all.set(piece, offset);
    offset += piece.length;
  }
  const count = Math.max(1, Math.floor(((all.length / sampleRate) * 1000) / pieceMs));
  const size = Math.floor(all.length / count);
  return Array.from({ length: count }, (_, index) => [
    all.subarray(index * size, index === count - 1 ? all.length : (index + 1) * size),
  ]);
}

const milliseconds = (speech: Pcm16Mono16k[]) =>
  (speech.reduce((sum, piece) => sum + piece.length, 0) / sampleRate) * 1000;

function floats(speech: Pcm16Mono16k[]): Float32Array {
  const out = new Float32Array(speech.reduce((sum, piece) => sum + piece.length, 0));
  let offset = 0;
  for (const piece of speech) {
    for (let i = 0; i < piece.length; i++) out[offset + i] = (piece[i] ?? 0) / 0x8000;
    offset += piece.length;
  }
  return out;
}

export interface YourVoiceOptions {
  /** Where the learned voice is kept between runs. */
  file: string;
  /** Samples learned before, from the file. */
  samples?: Sample[];
  /** The speaker model; until it is set, Varys can't tell voices apart and learns nothing. */
  embedder?: Embedder;
  now?: () => Date;
  /** Writes the file; errors are traced, not thrown. */
  save?: (file: string, text: string) => Promise<void>;
  trace?: (line: string) => void;
}

/** How far a lesson got. */
export interface LessonProgress {
  /** Samples learned in it so far, all alike. */
  samples: number;
  /** Samples it needs. */
  needed: number;
  done: boolean;
}

/**
 * Learning the user's voice on purpose, from speech they say when asked, e.g. in setup. What
 * Varys learned before stays until the lesson is kept, which replaces it: what it learned by
 * chance may be wrong, e.g. a TV's voice, or from another microphone.
 */
export interface VoiceLesson {
  /** Learns from one stretch of the user's speech. Says what it did, for the user. */
  hear(speech: Pcm16Mono16k[]): string;
  progress(): LessonProgress;
  /** Keeps what the lesson learned in place of the voice learned before; false if not done. */
  keep(): boolean;
}

export interface YourVoice extends VoiceCheck {
  /** Starts telling voices apart with this speaker model, e.g. once it is downloaded. */
  use(embedder: Embedder): void;
  /** The speaker model is loaded, so Varys can tell voices apart and learn. */
  loaded(): boolean;
  /** How many times Varys has heard the user to learn their voice. */
  samples(): number;
  /** Starts learning the voice anew, from speech the user says when asked. */
  lesson(): VoiceLesson;
}

export function createYourVoice(options: YourVoiceOptions): YourVoice {
  let samples = [...(options.samples ?? [])];
  let embedder = options.embedder;
  /** Bits too short to learn from on their own, e.g. "Hey Varys" alone, until there is more. */
  let pending: Pcm16Mono16k[] = [];
  let profile = mean(samples);
  const now = options.now ?? (() => new Date());
  const save = options.save ?? saveFile;

  const ready = () => embedder !== undefined && enough(samples);

  /** Saves one after another, so an older save never lands over a newer one. */
  let saving = Promise.resolve();
  const persist = () => {
    const stored: Stored = { model: speakerModel.id, samples };
    const text = `${JSON.stringify(stored)}\n`;
    saving = saving
      .then(() => save(options.file, text))
      .catch((error: Error) =>
        options.trace?.(`could not keep what Varys learned of your voice: ${error.message}`),
      );
  };

  return {
    threshold: voiceThreshold,
    ready,
    use(next) {
      embedder = next;
    },
    loaded: () => embedder !== undefined,
    samples: () => samples.length,
    score(speech) {
      if (embedder === undefined || profile.length === 0) return 0;
      return dot(profile, unit(embedder.embed(floats(speech))));
    },
    learn(speech) {
      if (embedder === undefined) return "didn't learn your voice: its model isn't loaded";
      const heard = [...pending, ...speech];
      const ms = milliseconds(heard);
      if (ms < learnMinMs) {
        pending = heard;
        return "kept that bit of your voice, to learn from once there is more";
      }
      pending = [];
      const embedding = unit(embedder.embed(floats(heard)));
      const wasReady = ready();
      if (wasReady) {
        const score = dot(profile, embedding);
        if (score < voiceThreshold) {
          return `didn't learn your voice: it sounded like someone else (${score.toFixed(2)} alike)`;
        }
      }
      samples.push({ embedding, ms: Math.round(ms), at: now().toISOString() });
      if (samples.length > maxSamples) samples = samples.slice(-maxSamples);
      samples = withoutOddOne(samples);
      profile = mean(samples);
      persist();
      if (!wasReady && ready()) {
        return "learned your voice: from now on, other voices, like a TV, don't get Varys's attention";
      }
      return ready()
        ? `learned more of your voice (${samples.length} samples)`
        : `learning your voice (${samples.length} of ${readySamples} samples)`;
    },
    lesson() {
      let learned: Sample[] = [];
      /** Speech too short to learn from on its own, until there is more. */
      let short: Pcm16Mono16k[] = [];
      const progress = (): LessonProgress => ({
        samples: learned.length,
        needed: readySamples,
        done: enough(learned),
      });
      return {
        progress,
        hear(speech) {
          if (embedder === undefined) return "Varys can't learn voices: its model isn't loaded.";
          const heard = [...short, ...speech];
          if (milliseconds(heard) < learnMinMs) {
            short = heard;
            return "That was short; say a little more.";
          }
          short = [];
          for (const piece of pieces(heard, lessonPieceMs)) {
            const embedding = unit(embedder.embed(floats(piece)));
            const ms = Math.round(milliseconds(piece));
            learned.push({ embedding, ms, at: now().toISOString() });
          }
          const before = learned.length;
          // Long speech gave several samples at once, so more than one may be odd.
          for (let kept = withoutOddOne(learned); kept.length < learned.length; ) {
            learned = kept;
            kept = withoutOddOne(learned);
          }
          if (learned.length < before) {
            return "One of those didn't sound like the others, so it didn't count.";
          }
          return `Heard ${Math.min(learned.length, readySamples)} of ${readySamples}.`;
        },
        keep() {
          if (!progress().done) return false;
          samples = learned.slice(-maxSamples);
          profile = mean(samples);
          persist();
          return true;
        },
      };
    },
  };
}

/** How far Varys got learning the voice kept in `file`, for `varys doctor`. */
export async function voiceProgress(
  file: string,
): Promise<{ samples: number; needed: number; ready: boolean }> {
  const samples = await loadVoiceSamples(file);
  return { samples: samples.length, needed: readySamples, ready: enough(samples) };
}

async function saveFile(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, file);
}

/** Samples kept from before; none if the file is missing, unreadable or from another model. */
export async function loadVoiceSamples(file: string): Promise<Sample[]> {
  try {
    const stored = JSON.parse(await readFile(file, "utf8")) as Partial<Stored>;
    if (stored.model !== speakerModel.id || !Array.isArray(stored.samples)) return [];
    return stored.samples.filter(
      (sample): sample is Sample =>
        Array.isArray(sample?.embedding) &&
        sample.embedding.every((value) => typeof value === "number") &&
        typeof sample.ms === "number",
    );
  } catch {
    return [];
  }
}

/** The speaker model as an embedder. Throws if it isn't installed or can't be loaded. */
export function loadEmbedder(modelsDir: string): Embedder {
  const sherpa = loadSherpa();
  const extractor = new sherpa.SpeakerEmbeddingExtractor({
    model: modelPath(modelsDir, speakerModel),
    numThreads: 1,
  });
  return {
    embed(samples) {
      const stream = extractor.createStream();
      stream.acceptWaveform({ samples, sampleRate });
      stream.inputFinished();
      return extractor.compute(stream, false);
    },
  };
}

/**
 * The user's voice as learned so far. The speaker model loads now if it is installed;
 * otherwise it downloads in the background (40 MB), and Varys tells voices apart once it has.
 */
export async function openYourVoice(options: {
  file: string;
  modelsDir: string;
  trace: (line: string) => void;
}): Promise<YourVoice> {
  const voice = createYourVoice({
    file: options.file,
    samples: await loadVoiceSamples(options.file),
    trace: options.trace,
  });
  const load = () => {
    try {
      voice.use(loadEmbedder(options.modelsDir));
    } catch (error) {
      options.trace(`can't tell voices apart: ${(error as Error).message}`);
    }
  };
  if (await isModelInstalled(options.modelsDir, speakerModel)) {
    load();
  } else {
    options.trace("downloading the voice recognition model, to learn your voice");
    installModel(speakerModel, { modelsDir: options.modelsDir }).then(load, (error: Error) =>
      options.trace(`can't tell voices apart: ${error.message}`),
    );
  }
  return voice;
}
