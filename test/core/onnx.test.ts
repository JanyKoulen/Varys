import { describe, expect, it } from "vitest";
import { loadOnnxModel, onnxSessionOptions } from "../../src/core/onnx.js";
import { tinyOnnxModel } from "../vision/fixtures.js";

describe("loadOnnxModel", () => {
  it("runs a model with the native runtime", async () => {
    const model = tinyOnnxModel({
      inputs: ["pixel_values"],
      nodes: [{ op: "Identity", inputs: ["pixel_values"], output: "logits" }],
      output: "logits",
      dims: [1, 2, 3],
    });
    const runner = await loadOnnxModel(model, { threads: 1 });
    try {
      const data = Float32Array.from([1, 2, 3, 4, 5, 6]);
      const outputs = await runner.run({ data, dims: [1, 2, 3] });
      expect(outputs.logits?.dims).toEqual([1, 2, 3]);
      expect([...(outputs.logits?.data ?? [])]).toEqual([1, 2, 3, 4, 5, 6]);
    } finally {
      await runner.close();
    }
  });

  it("rejects models that take more than one input", async () => {
    const model = tinyOnnxModel({
      inputs: ["a", "b"],
      nodes: [{ op: "Add", inputs: ["a", "b"], output: "sum" }],
      output: "sum",
      dims: [1, 2],
    });
    await expect(loadOnnxModel(model)).rejects.toThrow(/one input/);
  });

  it("lets the runtime's threads sleep between runs instead of spinning", () => {
    expect(onnxSessionOptions({ threads: 2 })).toMatchObject({
      intraOpNumThreads: 2,
      extra: { session: { intra_op: { allow_spinning: "0" } } },
    });
  });
});
