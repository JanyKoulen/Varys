import { describe, expect, it } from "vitest";
import { describeCamera } from "../../src/app/camera-stats.js";

const bars = { person: 0.5, objects: 0.5 };

describe("describeCamera", () => {
  it("shows the frame rate, size and person score", () => {
    expect(
      describeCamera(
        "Kitchen phone",
        { framesPerSecond: 3, repeatedPerSecond: 0, width: 360, height: 640 },
        { score: 0.071 },
        bars,
      ),
    ).toBe("Kitchen phone: 3.0 frames/s, 360x640, person score 0.07 (needs 0.50)");
  });

  it("points out repeated frames and a missing score", () => {
    expect(
      describeCamera(
        "Kitchen phone",
        { framesPerSecond: 3, repeatedPerSecond: 2.8 },
        undefined,
        bars,
      ),
    ).toBe(
      "Kitchen phone: 3.0 frames/s (2.8 repeated, the camera may be paused), no person score yet",
    );
  });

  it("names the other things that pass their bar", () => {
    expect(
      describeCamera(
        "Desk",
        { framesPerSecond: 3, repeatedPerSecond: 0 },
        {
          score: 0.9,
          objects: [
            { name: "cup", count: 1, score: 0.71 },
            { name: "chair", count: 2, score: 0.64 },
            { name: "cell_phone", count: 1, score: 0.31 },
          ],
        },
        bars,
      ),
    ).toBe(
      "Desk: 3.0 frames/s, person score 0.90 (needs 0.50), also sees a cup (0.71), 2 chairs (0.64)",
    );
  });
});
