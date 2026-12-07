import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { writePrivateFile } from "./files.js";

// What Varys learns of the user's voice and face is kept as embeddings: a few numbers per
// sample, never audio or pictures, each made unit length so that how alike two are is their dot
// product (cosine similarity). These are the sums and the file both share.

/** How far a lesson (learning the user's voice or face on purpose) got. */
export interface LessonProgress {
  /** Samples learned in it so far, all alike. */
  samples: number;
  /** Samples it needs. */
  needed: number;
  done: boolean;
}

/** A learned sample: at least its embedding. */
export interface EmbeddingSample {
  embedding: readonly number[];
}

export function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
}

/** The vector scaled to length 1; all zeros stays all zeros. */
export function unitLength(vector: ArrayLike<number>): number[] {
  const norm = Math.sqrt(dot(vector, vector)) || 1;
  return Array.from(vector, (value) => value / norm);
}

/** The samples' average direction, unit length; empty when there are none. */
export function meanDirection(samples: readonly EmbeddingSample[]): number[] {
  const first = samples[0];
  if (first === undefined) return [];
  const sum = new Array<number>(first.embedding.length).fill(0);
  for (const sample of samples) {
    for (let i = 0; i < sum.length; i++) sum[i] = (sum[i] ?? 0) + (sample.embedding[i] ?? 0);
  }
  return unitLength(sum);
}

/** A file of samples as read back: its model, and its list of samples by any name. */
const storedFile = z.looseObject({ model: z.string() });

/**
 * Samples kept in `file` from before, listed under `list` (people's faces are kept as a list of
 * people, each with their samples); none if the file is missing, unreadable or from another
 * model, whose embeddings can't be compared with this one's. One that doesn't fit is left out,
 * not the whole file.
 */
export async function loadSamples<Sample>(
  file: string,
  model: string,
  sample: z.ZodType<Sample>,
  list = "samples",
): Promise<Sample[]> {
  try {
    const stored = storedFile.safeParse(JSON.parse(await readFile(file, "utf8")));
    if (!stored.success || stored.data.model !== model) return [];
    const items = z.array(z.unknown()).safeParse(stored.data[list]);
    if (!items.success) return [];
    return items.data.flatMap((each) => {
      const parsed = sample.safeParse(each);
      return parsed.success ? [parsed.data] : [];
    });
  } catch {
    return [];
  }
}

/** The text of a samples file, as `loadSamples` reads it back. */
export function samplesText(model: string, samples: readonly object[], list = "samples"): string {
  return `${JSON.stringify({ model, [list]: samples })}\n`;
}

/** Writes a samples file only the user can read, making its folder if needed. */
export async function saveSamplesFile(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writePrivateFile(file, text);
}

/**
 * Keeps a samples file up to date: each call writes the text after the write before, so an
 * older one never lands over a newer one. A write that fails goes to `failed`, not thrown.
 */
export function samplesKeeper(
  file: string,
  save: (file: string, text: string) => Promise<void>,
  failed: (error: unknown) => void,
): (text: string) => void {
  let saving = Promise.resolve();
  return (text) => {
    saving = saving.then(() => save(file, text)).catch(failed);
  };
}
