import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForState } from "../../../src/cli/wizard/varys-state.js";
import { errorMessage } from "../../../src/core/unknown.js";

describe("waiting for the running Varys", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops at once when stopped between tries", async () => {
    vi.useFakeTimers();
    let tries = 0;
    const notRunning = {
      watch: async () => {
        tries += 1;
        throw new Error("Varys isn't running.");
      },
    };
    const stop = new AbortController();
    let outcome = "waiting";
    void waitForState(notRunning, () => true, stop.signal).catch((error) => {
      outcome = errorMessage(error);
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(tries).toBe(1);
    stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toBe("stopped waiting");
  });
});
