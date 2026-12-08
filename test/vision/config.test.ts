import { describe, expect, it } from "vitest";
import { parseVisionConfig } from "../../src/vision/config.js";

describe("parseVisionConfig", () => {
  it("defaults to the local int8 RF-DETR detector", () => {
    expect(parseVisionConfig({})).toEqual({
      detector: { provider: "rf-detr-nano", model: "int8", threshold: 0.5, threads: 2 },
      presence: { framesPerSecond: 3, enterFrames: 3, leaveFrames: 3, leaveAfterSeconds: 10 },
      objects: { threshold: 0.5, goneAfterSeconds: 10 },
      faces: { enabled: true },
      look: { provider: "agent", maxSize: 1024, quality: 80 },
    });
    expect(parseVisionConfig()).toEqual(parseVisionConfig({}));
  });

  it("accepts overrides", () => {
    const config = parseVisionConfig({
      detector: { provider: "rf-detr-nano", model: "fp32", threshold: 0.7, threads: 4 },
      presence: { framesPerSecond: 1, leaveAfterSeconds: 120 },
    });
    expect(config.detector).toEqual({
      provider: "rf-detr-nano",
      model: "fp32",
      threshold: 0.7,
      threads: 4,
    });
    expect(config.presence).toEqual({
      framesPerSecond: 1,
      enterFrames: 3,
      leaveFrames: 3,
      leaveAfterSeconds: 120,
    });
  });

  it("leaves out a setting it doesn't know, and names it", () => {
    const ignored: string[] = [];
    const config = parseVisionConfig(
      { detector: { provider: "rf-detr-nano", treshold: 0.4 } },
      (setting) => ignored.push(setting),
    );
    expect(config.detector).toMatchObject({ provider: "rf-detr-nano", threshold: 0.5 });
    expect(ignored).toEqual(["detector.treshold"]);
  });

  it("rejects unknown providers and bad values", () => {
    expect(() => parseVisionConfig({ detector: { provider: "yolo" } })).toThrow(
      /config.json.s "vision" has problems/,
    );
    expect(() =>
      parseVisionConfig({ detector: { provider: "rf-detr-nano", threshold: 2 } }),
    ).toThrow(/threshold/);
    expect(() => parseVisionConfig({ presence: { enterFrames: 0 } })).toThrow(/enterFrames/);
    expect(() => parseVisionConfig({ presence: { framesPerSecond: 60 } })).toThrow(
      /framesPerSecond/,
    );
    expect(() => parseVisionConfig({ objects: { threshold: 0.1 } })).toThrow(/threshold/);
    expect(() => parseVisionConfig({ look: { provider: "gemini-live" } })).toThrow(
      /config.json.s "vision" has problems/,
    );
    expect(() => parseVisionConfig({ look: { provider: "agent", quality: 100 } })).toThrow(
      /quality/,
    );
  });
});
