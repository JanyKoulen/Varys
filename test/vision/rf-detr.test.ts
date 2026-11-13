import { describe, expect, it } from "vitest";
import { inputSize, personScore, seenObjects, toModelInput } from "../../src/vision/rf-detr.js";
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

describe("seenObjects", () => {
  it("names each thing by its COCO slot and counts the queries that found it", () => {
    // Slot 17 is a cat, 47 a cup, 77 a cell phone, 90 a toothbrush; 1 is a person.
    const seen = seenObjects(
      logits(300, 91, { "3:17": 2, "8:47": 1, "9:47": 0.5, "10:77": 0.1, "11:90": 3, "12:1": 5 }),
      0.5,
    );
    expect(seen.map(({ name, scores }) => ({ name, count: scores.length }))).toEqual([
      { name: "toothbrush", count: 1 },
      { name: "cat", count: 1 },
      { name: "cup", count: 2 },
      { name: "cell_phone", count: 1 },
    ]);
    const cup = seen[2]?.scores ?? [];
    expect(cup[0]).toBeCloseTo(1 / (1 + Math.exp(-1)), 6);
    expect(cup[1]).toBeCloseTo(1 / (1 + Math.exp(-0.5)), 6);
  });

  it("leaves out what scores under the bar, people and COCO's unused slots", () => {
    expect(
      seenObjects(logits(300, 91, { "1:17": -0.5, "2:1": 6, "4:12": 6, "5:0": 6 }), 0.5),
    ).toEqual([]);
  });

  it("checks the shape like the person score does", () => {
    expect(() => seenObjects({}, 0.5)).toThrow(/no logits/);
  });
});
