import { describe, expect, it } from "vitest";
import { createRetries, quietFor } from "../../src/sensors/retries.js";

function retries() {
  const lines: string[] = [];
  const kept = createRetries({
    name: "Porch",
    words: {
      on: "camera on",
      back: "the picture is back",
      lost: "lost the picture",
      never: "no picture",
    },
    log: (line) => lines.push(line),
    retryMs: 100,
    maxRetryMs: 300,
  });
  return { kept, lines };
}

describe("a device Varys keeps trying", () => {
  it("says once why it fails, and waits longer each time, up to the longest wait", () => {
    const { kept, lines } = retries();
    expect([kept.failed("refused"), kept.failed("refused"), kept.failed("refused")]).toEqual([
      100, 200, 300,
    ]);
    expect(lines).toEqual(["Porch: no picture (refused); trying again"]);
    expect(kept.everWorked).toBe(false);
  });

  it("says when it is on, when it is lost and when it is back, and waits the shortest again", () => {
    const { kept, lines } = retries();
    kept.working();
    kept.working();
    kept.failed(quietFor(20_000));
    kept.failed("refused");
    kept.working();
    expect(kept.failed("refused")).toBe(100);
    expect(lines).toEqual([
      "Porch: camera on",
      "Porch: lost the picture (nothing for 20 seconds); trying again",
      "Porch: the picture is back",
      "Porch: lost the picture (refused); trying again",
    ]);
    expect(kept.everWorked).toBe(true);
  });
});
