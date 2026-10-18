import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduleTick } from "../../src/core/events.js";
import type { Routine, Schedule } from "../../src/routines/routine.js";
import { createScheduler, nextFireTime } from "../../src/routines/schedule.js";

// Local-time dates, so the tests pass in any time zone. 18 Oct 2026 is a Sunday.
const sunday0800 = new Date(2026, 9, 18, 8, 0);

function scheduled(name: string, schedule: Schedule, enabled = true): Routine {
  return {
    name,
    trigger: { on: "schedule", schedule },
    instructions: "Check.",
    tools: [],
    attachFrame: false,
    cooldownMs: 0,
    timeoutMs: 120_000,
    enabled,
  };
}

describe("nextFireTime", () => {
  it("adds the interval for every-schedules", () => {
    expect(nextFireTime({ every: 3_600_000 }, sunday0800)).toEqual(new Date(2026, 9, 18, 9, 0));
  });

  it("picks the next time today or tomorrow", () => {
    const schedule = { at: ["07:00", "08:30"] };
    expect(nextFireTime(schedule, sunday0800)).toEqual(new Date(2026, 9, 18, 8, 30));
    expect(nextFireTime(schedule, new Date(2026, 9, 18, 8, 30))).toEqual(
      new Date(2026, 9, 19, 7, 0),
    );
  });

  it("skips days that aren't listed", () => {
    const weekdaysOnly: Schedule = { at: ["07:00"], days: ["mon", "tue", "wed", "thu", "fri"] };
    expect(nextFireTime(weekdaysOnly, new Date(2026, 9, 16, 9, 0))).toEqual(
      new Date(2026, 9, 19, 7, 0),
    );
  });

  it("finds a time a week later", () => {
    const sundays: Schedule = { at: ["07:00"], days: ["sun"] };
    expect(nextFireTime(sundays, sunday0800)).toEqual(new Date(2026, 9, 25, 7, 0));
  });
});

describe("scheduler", () => {
  let ticks: ScheduleTick[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(sunday0800);
    ticks = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function scheduler() {
    return createScheduler({ publish: (tick) => ticks.push(tick) });
  }

  it("publishes ticks when routines are due", async () => {
    const running = scheduler();
    running.update([
      scheduled("hourly", { every: 3_600_000 }),
      scheduled("half-past", { at: ["08:30"] }),
      scheduled("off", { every: 60_000 }, false),
    ]);

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(ticks.map((tick) => tick.routine)).toEqual(["half-past"]);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(ticks.map((tick) => tick.routine)).toEqual(["half-past", "hourly"]);
    expect(ticks[1]?.at).toBe(new Date(2026, 9, 18, 9, 0).toISOString());
    running.stop();
  });

  it("keeps the next run of unchanged routines across updates", async () => {
    const running = scheduler();
    running.update([scheduled("hourly", { every: 3_600_000 })]);
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    running.update([scheduled("hourly", { every: 3_600_000 })]);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(ticks).toHaveLength(1);
    running.stop();
  });

  it("drops removed routines and stops cleanly", async () => {
    const running = scheduler();
    running.update([scheduled("minutely", { every: 60_000 })]);
    expect([...running.upcoming().keys()]).toEqual(["minutely"]);
    running.update([]);
    expect(running.upcoming().size).toBe(0);
    running.update([scheduled("minutely", { every: 60_000 })]);
    running.stop();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(ticks).toHaveLength(0);
  });

  it("collapses missed runs after a jump in time into one tick", async () => {
    const running = scheduler();
    running.update([scheduled("minutely", { every: 60_000 })]);
    vi.setSystemTime(new Date(2026, 9, 18, 10, 0));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ticks).toHaveLength(1);
    running.stop();
  });
});
