import { type RgbImage, resizeRgb } from "./image.js";
import type { FloatTensor } from "./onnx.js";

// RF-DETR as exported by onnx-community: a 384x384 RGB input scaled to 0..1 with
// ImageNet mean/std, and 300 queries each with a box and 91 COCO class logits.
export const inputSize = 384;
const personClass = 1;
const mean = [0.485, 0.456, 0.406] as const;
const std = [0.229, 0.224, 0.225] as const;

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

/** Highest person probability over all queries. RF-DETR scores classes with independent sigmoids. */
export function personScore(outputs: Record<string, FloatTensor>): number {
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
  let best = Number.NEGATIVE_INFINITY;
  for (let q = 0; q < queries; q++) {
    const value = logits.data[q * classes + personClass] as number;
    if (value > best) best = value;
  }
  return 1 / (1 + Math.exp(-best));
}
