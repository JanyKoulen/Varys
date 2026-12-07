import { objectNames } from "../core/objects.js";
import type { FloatTensor } from "../core/onnx.js";
import type { SeenObject } from "../core/providers.js";
import { type RgbImage, resizeRgb } from "./image.js";

// RF-DETR as exported by onnx-community: a 384x384 RGB input scaled to 0..1 with
// ImageNet mean/std, and 300 queries each with a box and 91 COCO class logits.
export const inputSize = 384;
const personClass = 1;
const mean = [0.485, 0.456, 0.406] as const;
const std = [0.229, 0.224, 0.225] as const;

/**
 * The model's 91 class slots hold the COCO category ids: slot 1 is a person, 2 a bicycle, 90 a
 * toothbrush. Slot 0 and the ids COCO left unused (12, 26, 29, 30, 45, 66, 68, 69, 71, 83)
 * are empty.
 */
const unusedSlots = new Set([0, 12, 26, 29, 30, 45, 66, 68, 69, 71, 83]);
const slotNames: ReadonlyMap<number, string> = (() => {
  const names = new Map<number, string>();
  let next = 0;
  for (let slot = personClass + 1; next < objectNames.length; slot++) {
    if (unusedSlots.has(slot)) continue;
    names.set(slot, objectNames[next++] as string);
  }
  return names;
})();

export function toModelInput(image: RgbImage): FloatTensor {
  const resized = resizeRgb(image, inputSize, inputSize);
  const plane = inputSize * inputSize;
  const data = new Float32Array(plane * 3);
  for (let i = 0; i < plane; i++) {
    for (let c = 0; c < 3; c++) {
      const value = (resized.data[i * 3 + c] as number) / 255;
      data[c * plane + i] = (value - (mean[c] as number)) / (std[c] as number);
    }
  }
  return { data, dims: [1, 3, inputSize, inputSize] };
}

/** The class logits, checked to be one batch of queries by classes. */
function classLogits(outputs: Record<string, FloatTensor>): {
  data: Float32Array;
  queries: number;
  classes: number;
} {
  const logits = outputs.logits;
  if (logits === undefined) throw new Error("Model output has no logits");
  const [batch, queries, classes] = logits.dims;
  if (
    logits.dims.length !== 3 ||
    batch !== 1 ||
    queries === undefined ||
    classes === undefined ||
    classes <= personClass ||
    logits.data.length !== queries * classes
  ) {
    throw new Error(`Unexpected logits shape [${logits.dims.join(", ")}]`);
  }
  return { data: logits.data, queries, classes };
}

/**
 * Things are reported down to this score, below any bar a setting can choose, so how sure Varys
 * must be is decided where that setting is read.
 */
export const objectReportScore = 0.25;

const sigmoid = (logit: number) => 1 / (1 + Math.exp(-logit));

/** Highest person probability over all queries. RF-DETR scores classes with independent sigmoids. */
export function personScore(outputs: Record<string, FloatTensor>): number {
  const { data, queries, classes } = classLogits(outputs);
  let best = Number.NEGATIVE_INFINITY;
  for (let q = 0; q < queries; q++) {
    const value = data[q * classes + personClass] as number;
    if (value > best) best = value;
  }
  return sigmoid(best);
}

/**
 * The things other than people in the frame that score at least `minScore`, with the score of
 * each query that found one, strongest first. DETR models give each object one query, so the
 * number of scores is how many of that thing are in view.
 */
export function seenObjects(outputs: Record<string, FloatTensor>, minScore: number): SeenObject[] {
  const { data, queries, classes } = classLogits(outputs);
  // Compared as logits, so the sigmoid runs only for what passes.
  const bar = Math.log(minScore / (1 - minScore));
  const found = new Map<string, SeenObject>();
  for (let q = 0; q < queries; q++) {
    for (let slot = personClass + 1; slot < classes; slot++) {
      const logit = data[q * classes + slot] as number;
      if (logit < bar) continue;
      const name = slotNames.get(slot);
      if (name === undefined) continue;
      const seen = found.get(name) ?? { name, scores: [] };
      seen.scores.push(sigmoid(logit));
      found.set(name, seen);
    }
  }
  const things = [...found.values()];
  for (const thing of things) thing.scores.sort((left, right) => right - left);
  return things.sort((left, right) => (right.scores[0] ?? 0) - (left.scores[0] ?? 0));
}
