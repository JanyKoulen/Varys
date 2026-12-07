import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { longestTurnMs, restartsTurn, startTurnTimer } from "../../src/agents/turn-timer.js";

describe("a turn's time limit", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts over on a restart, but not past the cap on the whole turn", () => {
    const start = Date.now();
    let endedAt = 0;
    let ended = 0;
    const timer = startTurnTimer(5 * 60_000, () => {
      ended++;
      endedAt = Date.now() - start;
    });
    // A watch every four minutes would keep it going for ever without the cap.
    for (let minute = 4; minute < 40; minute += 4) {
      vi.advanceTimersByTime(4 * 60_000);
      if (ended > 0) break;
      timer.restart();
    }
    expect(ended).toBe(1);
    expect(endedAt).toBe(longestTurnMs);
  });

  it("ends at its own time without a restart, and never after it is cleared", () => {
    let ended = 0;
    startTurnTimer(1000, () => ended++);
    vi.advanceTimersByTime(999);
    expect(ended).toBe(0);
    vi.advanceTimersByTime(1);
    expect(ended).toBe(1);
    const cleared = startTurnTimer(1000, () => ended++);
    cleared.clear();
    vi.advanceTimersByTime(5000);
    expect(ended).toBe(1);
  });

  it("is started over only by Varys's watch, by either of its names", () => {
    expect(restartsTurn("mcp__varys__watch")).toBe(true);
    expect(restartsTurn("mcp__plugin_varys_varys__watch")).toBe(true);
    expect(restartsTurn("mcp__varys__look")).toBe(false);
    expect(restartsTurn("watch")).toBe(false);
  });
});
