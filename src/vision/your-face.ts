import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { writePrivateFile } from "../core/files.js";
import { errorMessage } from "../core/unknown.js";

// Varys learns the user's face from the times it hears the user's own voice while exactly one
// face looks at the camera, and from then on can tell the user from anyone else in view. A
// lesson learns it on purpose, in a few seconds of the user looking at the camera when asked.
// The face is kept as 128 numbers per sample (a face embedding), never as a picture, in
// ~/.varys/your-face.json. Deleting that file makes Varys forget it.

/** The file in Varys's home that keeps what it learned of the user's face. */
export const faceFileName = "your-face.json";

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
export const readySamples = 3;
/** A lesson takes more, from frames close together: a few seconds of looking at the camera. */
export const lessonSamples = 5;
/** Frames this close together in a lesson add little; the next one counts. */
const lessonEveryMs = 500;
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

/** A file of samples as read back: a sample that doesn't fit is left out, not the whole file. */
const storedFile = z.object({ model: z.string(), samples: z.array(z.unknown()) });
const storedSample = z.looseObject({ embedding: z.array(z.number()).length(128), at: z.string() });

/** The face model's id: samples from another model can't be compared. */
const model = "face-embedder-sface";

/** How far a lesson got. */
export interface LessonProgress {
  /** Samples learned in it so far, all alike. */
  samples: number;
  /** Samples it needs. */
  needed: number;
  done: boolean;
}

/**
 * Learning the user's face on purpose, from frames while they look at the camera when asked.
 * What Varys learned before stays until the lesson is kept, which replaces it.
 */
export interface FaceLesson {
  /** Learns from the user's face in one frame. Says what it did, for the user. */
  see(embedding: readonly number[]): string;
  progress(): LessonProgress;
  /** Keeps what the lesson learned in place of the face learned before; false if not done. */
  keep(): boolean;
}

export interface YourFace {
  /** It knows the user's face well enough to tell. */
  ready(): boolean;
  samples(): number;
  /** Starts learning the face anew, from the user looking at the camera when asked. */
  lesson(): FaceLesson;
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

/**
 * With three or more samples, without the ones least like the others when unlike them: the one
 * face in view while the user spoke wasn't theirs. Until there are three, two samples that
 * disagree wait for a third to settle which is the user.
 */
function withoutOddOnes(samples: Sample[]): Sample[] {
  let kept = samples;
  while (kept.length >= readySamples) {
    let worst = -1;
    let worstScore = Number.POSITIVE_INFINITY;
    kept.forEach((sample, index) => {
      const others = mean(kept.filter((_, other) => other !== index));
      const score = dot(others, sample.embedding);
      if (score < worstScore) {
        worst = index;
        worstScore = score;
      }
    });
    if (worstScore >= faceThreshold) return kept;
    kept = kept.filter((_, index) => index !== worst);
  }
  return kept;
}

/** Unit length, rounded to keep the file small. */
const rounded = (embedding: readonly number[]) =>
  unit(embedding).map((value) => Math.round(value * 10_000) / 10_000);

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

  /** Saves one after another, so an older save never lands over a newer one. */
  let saving = Promise.resolve();
  const persist = () => {
    const stored: Stored = { model, samples };
    const text = `${JSON.stringify(stored)}\n`;
    saving = saving
      .then(() => save(options.file, text))
      .catch((error: unknown) =>
        options.trace?.(`could not keep what Varys learned of your face: ${errorMessage(error)}`),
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
      samples.push({ embedding: rounded(embedding), at: now().toISOString() });
      if (samples.length > maxSamples) samples = samples.slice(-maxSamples);
      samples = withoutOddOnes(samples);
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
    lesson() {
      let learned: Sample[] = [];
      const progress = (): LessonProgress => ({
        samples: learned.length,
        needed: lessonSamples,
        done: learned.length >= lessonSamples,
      });
      return {
        progress,
        see(embedding) {
          const last = learned.at(-1);
          if (last !== undefined && now().getTime() - Date.parse(last.at) < lessonEveryMs) {
            return `Seen ${learned.length} of ${lessonSamples}.`;
          }
          learned.push({ embedding: rounded(embedding), at: now().toISOString() });
          const before = learned.length;
          learned = withoutOddOnes(learned);
          if (learned.length < before) {
            return "One of those faces didn't look like the others, so it didn't count.";
          }
          return `Seen ${learned.length} of ${lessonSamples}.`;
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

/** How far Varys got learning the face kept in `file`, for `varys doctor`. */
export async function faceProgress(
  file: string,
): Promise<{ samples: number; needed: number; ready: boolean }> {
  const samples = await loadFaceSamples(file);
  return { samples: samples.length, needed: readySamples, ready: samples.length >= readySamples };
}

async function saveFile(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writePrivateFile(file, text);
}

/** Samples kept from before; none if the file is missing, unreadable or from another model. */
export async function loadFaceSamples(file: string): Promise<Sample[]> {
  try {
    const stored = storedFile.safeParse(JSON.parse(await readFile(file, "utf8")));
    if (!stored.success || stored.data.model !== model) return [];
    return stored.data.samples.flatMap((sample) => {
      const parsed = storedSample.safeParse(sample);
      return parsed.success ? [parsed.data] : [];
    });
  } catch {
    return [];
  }
}
