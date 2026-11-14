import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRetry, type Wakeups } from "../../src/sensors/page/retry.js";

/** Wake-ups the test sends by hand, as the browser would on "online". */
function manualWakeups() {
  const listeners = new Set<() => void>();
  const wakeups: Wakeups = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const wake = () => {
    for (const listener of [...listeners]) listener();
  };
  return { wakeups, wake, listeners };
}

describe("retrying a dropped connection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits longer after each failed attempt, up to the longest wait", () => {
    const attempt = vi.fn();
    const { wakeups } = manualWakeups();
    const retry = createRetry(attempt, { firstMs: 1000, maxMs: 4000, wakeups, random: () => 1 });
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      const before = Date.now();
      retry.schedule();
      vi.runOnlyPendingTimers();
      waits.push(Date.now() - before);
    }
    expect(waits).toEqual([1000, 2000, 4000, 4000]);
    expect(attempt).toHaveBeenCalledTimes(4);
  });

  it("cuts each wait by up to half, so pages don't all come back at once", () => {
    const { wakeups } = manualWakeups();
    const retry = createRetry(() => {}, { firstMs: 1000, maxMs: 4000, wakeups, random: () => 0 });
    retry.schedule();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(499);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts again from the first wait once the connection works", () => {
    const { wakeups } = manualWakeups();
    const retry = createRetry(() => {}, { firstMs: 1000, maxMs: 8000, wakeups, random: () => 1 });
    retry.schedule();
    vi.runOnlyPendingTimers();
    retry.schedule();
    vi.runOnlyPendingTimers();
    retry.succeeded();
    const before = Date.now();
    retry.schedule();
    vi.runOnlyPendingTimers();
    expect(Date.now() - before).toBe(1000);
  });

  it("tries at once when the page comes back online, and only once", () => {
    const attempt = vi.fn();
    const { wakeups, wake, listeners } = manualWakeups();
    const retry = createRetry(attempt, { firstMs: 15_000, maxMs: 15_000, wakeups });
    retry.schedule();
    wake();
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
    vi.runAllTimers();
    wake();
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("doesn't stack attempts when told twice", () => {
    const attempt = vi.fn();
    const { wakeups } = manualWakeups();
    const retry = createRetry(attempt, { firstMs: 1000, maxMs: 1000, wakeups });
    retry.schedule();
    retry.schedule();
    vi.runAllTimers();
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("makes no attempt after it stops", () => {
    const attempt = vi.fn();
    const { wakeups, wake, listeners } = manualWakeups();
    const retry = createRetry(attempt, { firstMs: 1000, maxMs: 1000, wakeups });
    retry.schedule();
    retry.stop();
    wake();
    vi.runAllTimers();
    expect(attempt).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });
});
