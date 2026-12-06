import { describe, expect, it, vi } from "vitest";
import { watchComputerUse } from "../../src/app/at-computer.js";

describe("watchComputerUse", () => {
  it("tells where the user is each time the keyboard or mouse was used, unless Varys is at work", async () => {
    vi.useFakeTimers();
    try {
      let clock = 100_000;
      let idle: number | undefined = 2000;
      let working = false;
      const seen: [string, number][] = [];
      const stop = watchComputerUse({
        idleMs: async () => idle,
        userAt: (deviceId, at) => seen.push([deviceId, at]),
        working: () => working,
        now: () => clock,
        everyMs: 1000,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(seen).toEqual([["computer", 98_000]]);
      // Still the same use: nothing new.
      clock += 1000;
      idle = 3000;
      await vi.advanceTimersByTimeAsync(1000);
      expect(seen).toHaveLength(1);
      // Varys's own agent may be the one at the keyboard.
      working = true;
      clock += 1000;
      idle = 0;
      await vi.advanceTimersByTimeAsync(1000);
      expect(seen).toHaveLength(1);
      working = false;
      clock += 1000;
      idle = 0;
      await vi.advanceTimersByTimeAsync(1000);
      expect(seen).toEqual([
        ["computer", 98_000],
        ["computer", 103_000],
      ]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves out input Varys's own hands on the screen made", async () => {
    vi.useFakeTimers();
    try {
      const seen: number[] = [];
      const stop = watchComputerUse({
        idleMs: async () => 0,
        userAt: (_deviceId, at) => seen.push(at),
        working: () => false,
        ownUse: (at) => at < 2000,
        now: () => 1000,
        everyMs: 1000,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(seen).toEqual([]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes on looking after a look fails, once the computer has answered", async () => {
    vi.useFakeTimers();
    try {
      const answers = [1000, undefined, undefined, undefined, 0];
      const seen: number[] = [];
      let clock = 10_000;
      watchComputerUse({
        idleMs: async () => answers.shift(),
        userAt: (_deviceId, at) => seen.push(at),
        working: () => false,
        now: () => clock,
        everyMs: 1000,
      });
      for (let look = 0; look < 5; look += 1) {
        await vi.advanceTimersByTimeAsync(look === 0 ? 0 : 1000);
        clock += 1000;
      }
      expect(seen).toEqual([9000, 14_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops looking where the computer can't tell", async () => {
    vi.useFakeTimers();
    try {
      const idleMs = vi.fn(async () => undefined);
      watchComputerUse({ idleMs, userAt: () => {}, working: () => false, everyMs: 1000 });
      await vi.advanceTimersByTimeAsync(5000);
      expect(idleMs).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
