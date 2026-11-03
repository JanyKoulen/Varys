import { describe, expect, it } from "vitest";
import {
  alignFace,
  decodeFaces,
  type Face,
  faceDetectorSize,
  faceEmbedding,
  headTurn,
  minEmbedSize,
  seeFaces,
  similarityTransform,
  toFaceDetectorInput,
} from "../../src/vision/faces.js";
import type { FloatTensor, ModelRunner } from "../../src/vision/onnx.js";
import { gradientImage, solidImage } from "./fixtures.js";

const strides = [8, 16, 32] as const;

/** YuNet outputs with nothing found, and a way to put a face in one grid cell. */
function yunetOutputs() {
  const outputs: Record<string, FloatTensor> = {};
  for (const stride of strides) {
    const cells = (faceDetectorSize / stride) ** 2;
    outputs[`cls_${stride}`] = { data: new Float32Array(cells), dims: [1, cells, 1] };
    outputs[`obj_${stride}`] = { data: new Float32Array(cells), dims: [1, cells, 1] };
    outputs[`bbox_${stride}`] = { data: new Float32Array(cells * 4), dims: [1, cells, 4] };
    outputs[`kps_${stride}`] = { data: new Float32Array(cells * 10), dims: [1, cells, 10] };
  }
  const place = (stride: number, row: number, col: number, score: number, sizeLog = 0) => {
    const cols = faceDetectorSize / stride;
    const cell = row * cols + col;
    (outputs[`cls_${stride}`] as FloatTensor).data[cell] = score;
    (outputs[`obj_${stride}`] as FloatTensor).data[cell] = score;
    (outputs[`bbox_${stride}`] as FloatTensor).data.set([0.5, 0.5, sizeLog, sizeLog], cell * 4);
    // Eyes, nose and mouth corners spread over the cell, head on.
    (outputs[`kps_${stride}`] as FloatTensor).data.set(
      [0.2, 0.3, 0.8, 0.3, 0.5, 0.55, 0.3, 0.8, 0.7, 0.8],
      cell * 10,
    );
  };
  return { outputs, place };
}

function face(landmarks: [number, number][], width = 100): Face {
  return {
    box: { x: 0, y: 0, width, height: width },
    landmarks: landmarks.map(([x, y]) => ({ x, y })) as Face["landmarks"],
    score: 0.9,
  };
}

describe("toFaceDetectorInput", () => {
  it("puts the frame top left in a black 640x640 square, as BGR", () => {
    const { input, letterbox } = toFaceDetectorInput(solidImage(320, 180, [10, 20, 30]));
    expect(input.dims).toEqual([1, 3, 640, 640]);
    expect(letterbox.scale).toBe(1);
    const plane = 640 * 640;
    expect([input.data[0], input.data[plane], input.data[2 * plane]]).toEqual([30, 20, 10]);
    // Past the frame it stays black.
    expect(input.data[200 * 640 + 10]).toBe(0);
  });

  it("shrinks a larger frame to fit", () => {
    const { letterbox } = toFaceDetectorInput(gradientImage(1280, 720));
    expect(letterbox.scale).toBe(0.5);
  });
});

describe("decodeFaces", () => {
  it("finds a face where a grid cell scores it, in frame pixels", () => {
    const { outputs, place } = yunetOutputs();
    place(32, 2, 3, 0.95, Math.log(3));
    const [found, ...rest] = decodeFaces(outputs, { scale: 0.5 });
    expect(rest).toEqual([]);
    expect(found?.score).toBeCloseTo(0.95, 5);
    // Centre (3.5, 2.5) cells of 32 px, 96 px wide, all doubled for the 0.5 scale.
    expect(found?.box.x).toBeCloseTo((3.5 * 32 - 48) * 2, 3);
    expect(found?.box.width).toBeCloseTo(192, 3);
    expect(found?.landmarks[2].x).toBeCloseTo((3 + 0.5) * 32 * 2, 3);
  });

  it("drops weak scores and the same face found twice", () => {
    const { outputs, place } = yunetOutputs();
    place(8, 10, 10, 0.9, Math.log(4));
    place(8, 10, 11, 0.85, Math.log(4));
    place(8, 40, 40, 0.5);
    expect(decodeFaces(outputs, { scale: 1 })).toHaveLength(1);
  });

  it("refuses outputs of the wrong size", () => {
    const { outputs } = yunetOutputs();
    outputs.cls_8 = { data: new Float32Array(3), dims: [1, 3, 1] };
    expect(() => decodeFaces(outputs, { scale: 1 })).toThrow(/cls_8/);
  });
});

describe("similarityTransform", () => {
  it("recovers a rotation, scale and shift", () => {
    const from = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 5, y: 8 },
    ];
    const angle = 0.3;
    const scale = 2;
    const a = scale * Math.cos(angle);
    const b = scale * Math.sin(angle);
    const to = from.map((p) => ({ x: a * p.x - b * p.y + 7, y: b * p.x + a * p.y - 3 }));
    const t = similarityTransform(from, to);
    expect(t.a).toBeCloseTo(a, 6);
    expect(t.b).toBeCloseTo(b, 6);
    expect(t.tx).toBeCloseTo(7, 6);
    expect(t.ty).toBeCloseTo(-3, 6);
  });
});

describe("alignFace", () => {
  it("cuts a 112x112 RGB face out of the frame", () => {
    const input = alignFace(
      solidImage(200, 200, [200, 100, 50]),
      face([
        [80, 90],
        [120, 90],
        [100, 110],
        [85, 130],
        [115, 130],
      ]),
    );
    expect(input.dims).toEqual([1, 3, 112, 112]);
    const middle = 56 * 112 + 56;
    expect(input.data[middle]).toBeCloseTo(200, 3);
    expect(input.data[112 * 112 + middle]).toBeCloseTo(100, 3);
    expect(input.data[2 * 112 * 112 + middle]).toBeCloseTo(50, 3);
  });
});

describe("headTurn", () => {
  it("is about 0 head on and grows as the head turns", () => {
    const eyes: [number, number][] = [
      [80, 90],
      [120, 90],
    ];
    const mouth: [number, number][] = [
      [85, 130],
      [115, 130],
    ];
    expect(headTurn(face([...eyes, [100, 110], ...mouth]))).toBeCloseTo(0, 6);
    expect(headTurn(face([...eyes, [116, 110], ...mouth]))).toBeCloseTo(0.4, 6);
  });
});

describe("faceEmbedding", () => {
  it("scales the 128 numbers to unit length", () => {
    const data = new Float32Array(128).fill(2);
    const embedding = faceEmbedding({ fc1: { data, dims: [1, 128] } });
    expect(embedding.reduce((sum, value) => sum + value * value, 0)).toBeCloseTo(1, 6);
  });
});

describe("seeFaces", () => {
  it("tells who only for faces big enough", async () => {
    const { outputs, place } = yunetOutputs();
    // A face 8x a 32 px cell wide, and a small one 8 px wide.
    place(32, 5, 5, 0.97, Math.log(8));
    place(8, 2, 2, 0.95, 0);
    const detector: ModelRunner = { run: async () => outputs, close: async () => {} };
    const embedded: FloatTensor[] = [];
    const embedder: ModelRunner = {
      async run(input) {
        embedded.push(input);
        return { fc1: { data: new Float32Array(128).fill(1), dims: [1, 128] } };
      },
      close: async () => {},
    };
    const seen = await seeFaces(gradientImage(640, 360), { detector, embedder });
    expect(seen).toHaveLength(2);
    const [big, small] = seen;
    expect(big?.size).toBeGreaterThanOrEqual(minEmbedSize);
    expect(big?.embedding).toHaveLength(128);
    expect(small?.size).toBeLessThan(minEmbedSize);
    expect(small?.embedding).toBeUndefined();
    expect(embedded).toHaveLength(1);
    expect(embedded[0]?.dims).toEqual([1, 3, 112, 112]);
  });
});
