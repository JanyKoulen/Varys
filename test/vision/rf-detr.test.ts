import { describe, expect, it } from "vitest";
import { inputSize, personScore, toModelInput } from "../../src/vision/rf-detr.js";
import { solidImage } from "./fixtures.js";

function logits(queries: number, classes: number, set: Record<string, number>) {
  const data = new Float32Array(queries * classes).fill(-10);
  for (const [key, value] of Object.entries(set)) {
    const [q, c] = key.split(":").map(Number) as [number, number];
    data[q * classes + c] = value;
  }
  return { logits: { data, dims: [1, queries, classes] } };
}

describe("toModelInput", () => {
  it("produces a normalized CHW tensor at the model size", () => {
    const tensor = toModelInput(solidImage(64, 32, [255, 0, 128]));
    expect(tensor.dims).toEqual([1, 3, inputSize, inputSize]);
    const plane = inputSize * inputSize;
    expect(tensor.data[0]).toBeCloseTo((1 - 0.485) / 0.229, 4);
    expect(tensor.data[plane]).toBeCloseTo((0 - 0.456) / 0.224, 4);
    expect(tensor.data[2 * plane + plane - 1]).toBeCloseTo((128 / 255 - 0.406) / 0.225, 4);
  });
});

describe("personScore", () => {
  it("returns the sigmoid of the strongest person logit", () => {
    const score = personScore(logits(300, 91, { "4:1": 0, "17:1": 2, "20:5": 9 }));
    expect(score).toBeCloseTo(1 / (1 + Math.exp(-2)), 6);
  });

  it("ignores confident detections of other classes", () => {
    expect(personScore(logits(300, 91, { "3:17": 8, "8:62": 6 }))).toBeLessThan(0.001);
  });

  it("rejects outputs with an unexpected shape", () => {
    expect(() => personScore({})).toThrow(/no logits/);
    expect(() => personScore({ logits: { data: new Float32Array(10), dims: [1, 5, 1] } })).toThrow(
      /shape/,
    );
    expect(() =>
      personScore({ logits: { data: new Float32Array(10), dims: [1, 300, 91] } }),
    ).toThrow(/shape/);
  });
});
