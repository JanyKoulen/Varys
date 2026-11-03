import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

// Varys learns the user's face from the times it hears the user's own voice while exactly one
// face looks at the camera, and from then on can tell the user from anyone else in view. The
// face is kept as 128 numbers per sample (a face embedding), never as a picture, in
// ~/.varys/your-face.json. Deleting that file makes Varys forget it.

/**
 * How alike (cosine similarity of SFace embeddings) a face must be to the learned face to be
 * the user's. OpenCV suggests 0.363. On test photos, the same person in different photos scored
 * 0.6 to 0.98 and different people at most 0.3; one camera in one room is easier than that.
 */
export const faceThreshold = 0.4;
/** Faces narrower than this (frame pixels) are too small or blurry to learn from. */
export const learnMinSize = 80;
/** Faces turned further than this (eye widths) aren't learned from: SFace is best head on. */
export const learnMaxTurn = 0.25;
/** Samples needed, all alike, before Varys trusts what it learned. */
const readySamples = 3;
/** Kept, newest last. Light and glasses change; old samples fall out. */
const maxSamples = 20;
/** One sample per this long at most, so one conversation doesn't fill the samples. */
const learnEveryMs = 60_000;

interface Sample {
  /** Unit length, rounded to keep the file small. */
  embedding: number[];
  at: string;
}

interface Stored {
  model: string;
  samples: Sample[];
}

/** The face model's id: samples from another model can't be compared. */
const model = "face-embedder-sface";

export interface YourFace {
  /** It knows the user's face well enough to tell. */
  ready(): boolean;
  samples(): number;
  /** How alike this face is to the user's: 1 the same, 0 or less unrelated. */
  score(embedding: readonly number[]): number;
  /** The face is the user's, once Varys knows it. */
  isYou(embedding: readonly number[]): boolean;
  /**
   * Learns from a face that is, as far as Varys can tell, the user's. Says what it did, for the
   * trace, and whether it learned anything.
   */
  learn(embedding: readonly number[]): { learned: boolean; note: string };
}

export interface YourFaceOptions {
  /** Where the learned face is kept between runs. */
  file: string;
  /** Samples learned before, from the file. */
  samples?: Sample[];
  now?: () => Date;
  /** Writes the file; errors are traced, not thrown. */
  save?: (file: string, text: string) => Promise<void>;
  trace?: (line: string) => void;
}

function dot(a: readonly number[], b: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
}

function unit(vector: readonly number[]): number[] {
  const norm = Math.sqrt(dot(vector, vector)) || 1;
  return vector.map((value) => value / norm);
}

function mean(samples: readonly Sample[]): number[] {
  const first = samples[0];
  if (first === undefined) return [];
  const sum = new Array<number>(first.embedding.length).fill(0);
  for (const sample of samples) {
    for (let i = 0; i < sum.length; i++) sum[i] = (sum[i] ?? 0) + (sample.embedding[i] ?? 0);
  }
  return unit(sum);
}

export function createYourFace(options: YourFaceOptions): YourFace {
  let samples = [...(options.samples ?? [])];
  let profile = mean(samples);
  const now = options.now ?? (() => new Date());
  const save = options.save ?? saveFile;

  /** All samples agree with the rest; see `dropOddOne`. */
  const ready = () => samples.length >= readySamples;

  /**
   * With three or more samples, drops the one least like the others if it is unlike them: the
   * one face in view while the user spoke wasn't theirs. Until there are three, two samples that
   * disagree wait for a third to settle which is the user.
   */
  const dropOddOne = () => {
    while (samples.length >= readySamples) {
      let worst = -1;
      let worstScore = Number.POSITIVE_INFINITY;
      samples.forEach((sample, index) => {
        const others = mean(samples.filter((_, other) => other !== index));
        const score = dot(others, sample.embedding);
        if (score < worstScore) {
          worst = index;
          worstScore = score;
        }
      });
      if (worstScore >= faceThreshold) return;
      samples = samples.filter((_, index) => index !== worst);
    }
  };

  /** Saves one after another, so an older save never lands over a newer one. */
  let saving = Promise.resolve();
  const persist = () => {
    const stored: Stored = { model, samples };
    const text = `${JSON.stringify(stored)}\n`;
    saving = saving
      .then(() => save(options.file, text))
      .catch((error: Error) =>
        options.trace?.(`could not keep what Varys learned of your face: ${error.message}`),
      );
  };

  const score = (embedding: readonly number[]) =>
    profile.length === 0 ? 0 : dot(profile, unit(embedding));

  return {
    ready,
    samples: () => samples.length,
    score,
    isYou: (embedding) => ready() && score(embedding) >= faceThreshold,
    learn(embedding) {
      const last = samples.at(-1);
      if (last !== undefined && now().getTime() - Date.parse(last.at) < learnEveryMs) {
        return { learned: false, note: "already learned your face a moment ago" };
      }
      const wasReady = ready();
      if (wasReady && score(embedding) < faceThreshold) {
        const alike = score(embedding).toFixed(2);
        return { learned: false, note: `didn't learn the face in view: it isn't yours (${alike})` };
      }
      const rounded = unit(embedding).map((value) => Math.round(value * 10_000) / 10_000);
      samples.push({ embedding: rounded, at: now().toISOString() });
      if (samples.length > maxSamples) samples = samples.slice(-maxSamples);
      dropOddOne();
      profile = mean(samples);
      persist();
      if (!wasReady && ready()) {
        return {
          learned: true,
          note: "learned your face: from now on Varys can tell you from others on camera",
        };
      }
      return {
        learned: true,
        note: ready()
          ? `learned more of your face (${samples.length} samples)`
          : `learning your face (${samples.length} of ${readySamples} samples)`,
      };
    },
  };
}

async function saveFile(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, file);
}

/** Samples kept from before; none if the file is missing, unreadable or from another model. */
export async function loadFaceSamples(file: string): Promise<Sample[]> {
  try {
    const stored = JSON.parse(await readFile(file, "utf8")) as Partial<Stored>;
    if (stored.model !== model || !Array.isArray(stored.samples)) return [];
    return stored.samples.filter(
      (sample): sample is Sample =>
        Array.isArray(sample?.embedding) &&
        sample.embedding.length === 128 &&
        sample.embedding.every((value) => typeof value === "number") &&
        typeof sample.at === "string",
    );
  } catch {
    return [];
  }
}
