import { describe, expect, it } from "vitest";
import { logMel, melFrames } from "../../src/voice/log-mel.js";

/** Two seconds of a 220 Hz hum, quieter after 1.5 s, under a 3 kHz tone. */
function hum(): Float32Array {
  return Float32Array.from({ length: 32_000 }, (_, i) => {
    const t = i / 16_000;
    const loud = i < 24_000 ? 1 : 0.5;
    return 0.3 * Math.sin(2 * Math.PI * 220 * t) * loud + 0.1 * Math.sin(2 * Math.PI * 3000 * t);
  });
}

const at = (features: Float32Array, band: number, frame: number) =>
  features[band * melFrames + frame];

describe("logMel", () => {
  it("gives the features Whisper's feature extractor gives, with the audio at the end", () => {
    // Values from Hugging Face's WhisperFeatureExtractor steps, run with numpy on the same audio.
    const features = logMel(hum());
    expect(features).toHaveLength(80 * 800);
    expect(at(features, 0, 0)).toBeCloseTo(-0.2023016, 5);
    expect(at(features, 5, 650)).toBeCloseTo(1.7976913, 5);
    expect(at(features, 5, 799)).toBeCloseTo(1.6462466, 5);
    expect(at(features, 54, 700)).toBeCloseTo(1.4603953, 5);
    expect(at(features, 55, 700)).toBeCloseTo(1.4368119, 5);
    expect(at(features, 79, 799)).toBeCloseTo(-0.1507751, 5);
    const mean = features.reduce((sum, value) => sum + value, 0) / features.length;
    expect(mean).toBeCloseTo(-0.1342466, 5);
  });

  it("keeps only the last 8 seconds of longer audio", () => {
    const end = hum();
    const long = new Float32Array(128_000 + 40_000);
    long.set(end, long.length - end.length);
    long.fill(0.5, 0, 40_000);
    expect(logMel(long)).toEqual(logMel(end));
  });
});
