import { describe, expect, it } from "vitest";
import { startTestServer } from "./helpers.js";

describe("after the computer wakes", () => {
  it("looks for its speakers and cameras again at once", async () => {
    let wake: (sleptMs: number) => void = () => {};
    let castSearches = 0;
    let cameraSearches = 0;
    const lines: string[] = [];
    const t = await startTestServer({
      watchForWake: (onWake) => {
        wake = onWake;
        return () => {};
      },
      findCastDevices: async () => {
        castSearches += 1;
        return [];
      },
      findOnvifCameras: async () => {
        cameraSearches += 1;
        return [];
      },
      log: (line) => lines.push(line),
    });
    try {
      await expect.poll(() => castSearches).toBe(1);
      await expect.poll(() => cameraSearches).toBe(1);
      wake(45 * 60_000);
      await expect.poll(() => castSearches).toBe(2);
      await expect.poll(() => cameraSearches).toBe(2);
      expect(lines).toContain(
        "the computer woke up after 45 minutes; looking for the network and devices again",
      );
    } finally {
      await t.cleanup();
    }
  });
});
