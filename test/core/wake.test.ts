import { afterEach, describe, expect, it, vi } from "vitest";
import { watchForWake } from "../../src/core/wake.js";

describe("noticing the computer wake from sleep", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("tells when far more time went by than a timer waits, and not otherwise", () => {
    vi.useFakeTimers();
    let time = 0;
    const woke: number[] = [];
    const stop = watchForWake((slept) => woke.push(slept), { everyMs: 5000, now: () => time });
    for (let step = 0; step < 10; step++) {
      time += 5000;
      vi.advanceTimersByTime(5000);
    }
    expect(woke).toEqual([]);
    // The computer sleeps for an hour: the next tick finds the hour gone.
    time += 60 * 60_000;
    vi.advanceTimersByTime(5000);
    expect(woke).toEqual([60 * 60_000]);
    stop();
    time += 60 * 60_000;
    vi.advanceTimersByTime(5000);
    expect(woke).toHaveLength(1);
  });
});
