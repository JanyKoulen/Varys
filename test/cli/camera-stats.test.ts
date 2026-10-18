import { describe, expect, it } from "vitest";
import { describeCamera } from "../../src/cli/camera-stats.js";

describe("describeCamera", () => {
  it("shows the frame rate, size and person score", () => {
    expect(
      describeCamera(
        "Kitchen phone",
        { framesPerSecond: 3, repeatedPerSecond: 0, width: 360, height: 640 },
        0.071,
        0.5,
      ),
    ).toBe("Kitchen phone: 3.0 frames/s, 360x640, person score 0.07 (needs 0.50)");
  });

  it("points out repeated frames and a missing score", () => {
    expect(
      describeCamera(
        "Kitchen phone",
        { framesPerSecond: 3, repeatedPerSecond: 2.8 },
        undefined,
        0.5,
      ),
    ).toBe(
      "Kitchen phone: 3.0 frames/s (2.8 repeated, the camera may be paused), no person score yet",
    );
  });
});
