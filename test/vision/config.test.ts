import { describe, expect, it } from "vitest";
import { parseVisionConfig } from "../../src/vision/config.js";

describe("parseVisionConfig", () => {
  it("defaults to the local int8 RF-DETR detector", () => {
    expect(parseVisionConfig({})).toEqual({
      detector: { provider: "rf-detr-nano", model: "int8", threshold: 0.5, threads: 2 },
    });
    expect(parseVisionConfig()).toEqual(parseVisionConfig({}));
  });

  it("accepts overrides", () => {
    const config = parseVisionConfig({
      detector: { provider: "rf-detr-nano", model: "fp32", threshold: 0.7, threads: 4 },
    });
    expect(config.detector).toEqual({
      provider: "rf-detr-nano",
      model: "fp32",
      threshold: 0.7,
      threads: 4,
    });
  });

  it("rejects unknown providers, bad values and typos", () => {
    expect(() => parseVisionConfig({ detector: { provider: "yolo" } })).toThrow(
      /Invalid vision config/,
    );
    expect(() =>
      parseVisionConfig({ detector: { provider: "rf-detr-nano", threshold: 2 } }),
    ).toThrow(/threshold/);
    expect(() =>
      parseVisionConfig({ detector: { provider: "rf-detr-nano", treshold: 0.4 } }),
    ).toThrow(/treshold/);
  });
});
