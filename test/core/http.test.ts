import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RequestTimeout, requestControl } from "../../src/core/http.js";
import { errorMessage } from "../../src/core/unknown.js";

describe("requestControl", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts with RequestTimeout once the time is up", async () => {
    const call = requestControl({ service: "OpenAI", timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(call.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(call.signal.aborted).toBe(true);
    expect(call.signal.reason).toBeInstanceOf(RequestTimeout);
    expect(errorMessage(call.signal.reason)).toBe("OpenAI did not answer within 10 s");
  });

  it("no longer times out once the clock is stopped, but can still be aborted", async () => {
    const call = requestControl({ service: "OpenAI", timeoutMs: 1000 });
    call.stopClock();
    await vi.advanceTimersByTimeAsync(5000);
    expect(call.signal.aborted).toBe(false);
    call.abort();
    expect(call.signal.aborted).toBe(true);
  });

  it("stops with the caller's signal, already aborted or later, and leaves no timer", async () => {
    const stopped = new AbortController();
    stopped.abort();
    expect(
      requestControl({ service: "x", timeoutMs: 1000, signal: stopped.signal }).signal.aborted,
    ).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const later = new AbortController();
    const call = requestControl({ service: "x", timeoutMs: 1000, signal: later.signal });
    expect(vi.getTimerCount()).toBe(1);
    later.abort();
    expect(call.signal.aborted).toBe(true);
    expect(call.signal.reason).not.toBeInstanceOf(RequestTimeout);
    expect(vi.getTimerCount()).toBe(0);
  });
});
