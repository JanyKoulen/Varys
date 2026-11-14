import type { SeenFace } from "../core/providers.js";
import { type RgbImage, resizeRgb } from "./image.js";
import type { FloatTensor, ModelRunner } from "./onnx.js";

// Faces in a camera frame, and who they are. Two small models from the OpenCV model zoo:
// YuNet finds faces with five landmarks each (eyes, nose tip, mouth corners), and SFace turns
// a face lined up by those landmarks into 128 numbers that are alike for the same person.

/** YuNet as exported to ONNX takes a fixed 640x640 BGR picture, 0 to 255, no mean or scale. */
export const faceDetectorSize = 640;
/** SFace takes a 112x112 RGB face, 0 to 255, lined up on the standard five-point template. */
export const faceEmbedderSize = 112;

export interface Point {
  x: number;
  y: number;
}

export interface Face {
  /** In frame pixels. */
  box: { x: number; y: number; width: number; height: number };
  /** Right eye, left eye (as seen in the picture: left to right), nose tip, mouth corners. */
  landmarks: [Point, Point, Point, Point, Point];
  score: number;
}

/** Where the frame went in the detector's square input: scaled by `scale`, top-left aligned. */
export interface Letterbox {
  scale: number;
}

/** The frame fitted into the detector's square, the rest left black. */
export function toFaceDetectorInput(image: RgbImage): { input: FloatTensor; letterbox: Letterbox } {
  const size = faceDetectorSize;
  const scale = Math.min(1, size / image.width, size / image.height);
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const fitted = scale === 1 ? image : resizeRgb(image, width, height);
  const plane = size * size;
  const data = new Float32Array(plane * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const from = (y * width + x) * 3;
      const to = y * size + x;
      // BGR, as OpenCV feeds it.
      data[to] = fitted.data[from + 2] as number;
      data[plane + to] = fitted.data[from + 1] as number;
      data[2 * plane + to] = fitted.data[from] as number;
    }
  }
  return { input: { data, dims: [1, 3, size, size] }, letterbox: { scale } };
}

const strides = [8, 16, 32] as const;

function output(outputs: Record<string, FloatTensor>, name: string, length: number): Float32Array {
  const tensor = outputs[name];
  if (tensor === undefined) throw new Error(`Face detector output has no ${name}`);
  if (tensor.data.length !== length) {
    throw new Error(`Face detector output ${name} has ${tensor.data.length} values, not ${length}`);
  }
  return tensor.data;
}

function clamp01(value: number): number {
  return value < 0 ? 0 : Math.min(value, 1);
}

function overlap(a: Face["box"], b: Face["box"]): number {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const shared = Math.max(0, right - left) * Math.max(0, bottom - top);
  const union = a.width * a.height + b.width * b.height - shared;
  return union <= 0 ? 0 : shared / union;
}

/**
 * The faces YuNet found, best first, in frame pixels. Decoded the way OpenCV's FaceDetectorYN
 * does: each grid cell scores a face as the square root of its class and object scores.
 */
export function decodeFaces(
  outputs: Record<string, FloatTensor>,
  letterbox: Letterbox,
  options: { threshold?: number; maxFaces?: number } = {},
): Face[] {
  const threshold = options.threshold ?? 0.8;
  const found: Face[] = [];
  for (const stride of strides) {
    const cols = faceDetectorSize / stride;
    const cells = cols * cols;
    const cls = output(outputs, `cls_${stride}`, cells);
    const obj = output(outputs, `obj_${stride}`, cells);
    const bbox = output(outputs, `bbox_${stride}`, cells * 4);
    const kps = output(outputs, `kps_${stride}`, cells * 10);
    for (let cell = 0; cell < cells; cell++) {
      const score = Math.sqrt(clamp01(cls[cell] as number) * clamp01(obj[cell] as number));
      if (score < threshold) continue;
      const row = Math.floor(cell / cols);
      const col = cell % cols;
      const cx = (col + (bbox[cell * 4] as number)) * stride;
      const cy = (row + (bbox[cell * 4 + 1] as number)) * stride;
      const w = Math.exp(bbox[cell * 4 + 2] as number) * stride;
      const h = Math.exp(bbox[cell * 4 + 3] as number) * stride;
      const point = (n: number): Point => ({
        x: ((col + (kps[cell * 10 + 2 * n] as number)) * stride) / letterbox.scale,
        y: ((row + (kps[cell * 10 + 2 * n + 1] as number)) * stride) / letterbox.scale,
      });
      found.push({
        box: {
          x: (cx - w / 2) / letterbox.scale,
          y: (cy - h / 2) / letterbox.scale,
          width: w / letterbox.scale,
          height: h / letterbox.scale,
        },
        landmarks: [point(0), point(1), point(2), point(3), point(4)],
        score,
      });
    }
  }
  found.sort((a, b) => b.score - a.score);
  const kept: Face[] = [];
  for (const face of found) {
    if (kept.some((other) => overlap(other.box, face.box) > 0.3)) continue;
    kept.push(face);
    if (kept.length >= (options.maxFaces ?? 5)) break;
  }
  return kept;
}

/** Where SFace expects the five landmarks in its 112x112 input (the ArcFace template). */
const template: readonly Point[] = [
  { x: 38.2946, y: 51.6963 },
  { x: 73.5318, y: 51.5014 },
  { x: 56.0252, y: 71.7366 },
  { x: 41.5493, y: 92.3655 },
  { x: 70.7299, y: 92.2041 },
];

/**
 * The rotation, scale and shift that best moves `from` onto `to` (least squares, no mirroring):
 * x' = a·x − b·y + tx, y' = b·x + a·y + ty.
 */
export function similarityTransform(
  from: readonly Point[],
  to: readonly Point[],
): { a: number; b: number; tx: number; ty: number } {
  const n = from.length;
  let fx = 0;
  let fy = 0;
  let tx = 0;
  let ty = 0;
  for (let i = 0; i < n; i++) {
    fx += (from[i] as Point).x / n;
    fy += (from[i] as Point).y / n;
    tx += (to[i] as Point).x / n;
    ty += (to[i] as Point).y / n;
  }
  let dotSum = 0;
  let crossSum = 0;
  let norm = 0;
  for (let i = 0; i < n; i++) {
    const sx = (from[i] as Point).x - fx;
    const sy = (from[i] as Point).y - fy;
    const dx = (to[i] as Point).x - tx;
    const dy = (to[i] as Point).y - ty;
    dotSum += sx * dx + sy * dy;
    crossSum += sx * dy - sy * dx;
    norm += sx * sx + sy * sy;
  }
  if (norm === 0) throw new Error("The face landmarks are all in one spot");
  const a = dotSum / norm;
  const b = crossSum / norm;
  return { a, b, tx: tx - (a * fx - b * fy), ty: ty - (b * fx + a * fy) };
}

/** The face cut out, turned upright and scaled onto SFace's template: RGB planes, 0 to 255. */
export function alignFace(image: RgbImage, face: Face): FloatTensor {
  const { a, b, tx, ty } = similarityTransform(face.landmarks, template);
  const size = faceEmbedderSize;
  const plane = size * size;
  const data = new Float32Array(plane * 3);
  const det = a * a + b * b;
  for (let v = 0; v < size; v++) {
    for (let u = 0; u < size; u++) {
      // The inverse transform finds where each output pixel comes from in the frame.
      const px = u - tx;
      const py = v - ty;
      const x = (a * px + b * py) / det;
      const y = (-b * px + a * py) / det;
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const wx = x - x0;
      const wy = y - y0;
      for (let c = 0; c < 3; c++) {
        const at = (xx: number, yy: number) =>
          xx < 0 || yy < 0 || xx >= image.width || yy >= image.height
            ? 0
            : (image.data[(yy * image.width + xx) * 3 + c] as number);
        const top = at(x0, y0) * (1 - wx) + at(x0 + 1, y0) * wx;
        const bottom = at(x0, y0 + 1) * (1 - wx) + at(x0 + 1, y0 + 1) * wx;
        data[c * plane + v * size + u] = top * (1 - wy) + bottom * wy;
      }
    }
  }
  return { data, dims: [1, 3, size, size] };
}

/** SFace's 128 numbers for one face, scaled to unit length so a dot product compares two. */
export function faceEmbedding(outputs: Record<string, FloatTensor>): number[] {
  const tensor = Object.values(outputs)[0];
  if (tensor === undefined || tensor.data.length !== 128) {
    throw new Error("Face embedder output is not 128 numbers");
  }
  let sum = 0;
  for (const value of tensor.data) sum += value * value;
  const norm = Math.sqrt(sum) || 1;
  return Array.from(tensor.data, (value) => value / norm);
}

/**
 * How far the head is turned, from the landmarks: the nose tip's distance from the middle of
 * the eyes, in eye widths. About 0 facing the camera; past about 0.3 either way, turned away.
 */
export function headTurn(face: Face): number {
  const [right, left, nose] = face.landmarks;
  const eyes = Math.hypot(left.x - right.x, left.y - right.y);
  if (eyes === 0) return 0;
  // Along the line through the eyes, so a tilted head isn't counted as turned.
  const ux = (left.x - right.x) / eyes;
  const uy = (left.y - right.y) / eyes;
  const mx = (left.x + right.x) / 2;
  const my = (left.y + right.y) / 2;
  return ((nose.x - mx) * ux + (nose.y - my) * uy) / eyes;
}

/** Faces turned less than this face the camera. */
export const facingTurn = 0.3;

/** The two face models, loaded in the detector thread. */
export interface FaceModels {
  detector: ModelRunner;
  embedder: ModelRunner;
}

/** Faces narrower than this, in frame pixels, are too small to tell who it is. */
export const minEmbedSize = 40;
/** At most this many faces are looked at in one frame. */
const maxFaces = 3;

/** Finds the faces in a frame and, for each big enough, the numbers that say who it is. */
export async function seeFaces(image: RgbImage, models: FaceModels): Promise<SeenFace[]> {
  const { input, letterbox } = toFaceDetectorInput(image);
  const faces = decodeFaces(await models.detector.run(input), letterbox, { maxFaces });
  const seen: SeenFace[] = [];
  const fraction = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
  for (const face of faces) {
    const size = Math.round(face.box.width);
    const turn = Math.round(headTurn(face) * 100) / 100;
    const box = {
      x: fraction(face.box.x / image.width),
      y: fraction(face.box.y / image.height),
      width: fraction(face.box.width / image.width),
      height: fraction(face.box.height / image.height),
    };
    if (size < minEmbedSize) {
      seen.push({ size, turn, box });
      continue;
    }
    const embedding = faceEmbedding(await models.embedder.run(alignFace(image, face)));
    seen.push({ size, turn, embedding, box });
  }
  return seen;
}
