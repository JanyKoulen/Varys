import type { ScheduleTick } from "../core/events.js";
import type { Routine, Schedule, Weekday } from "./routine.js";
import { weekdays } from "./routine.js";
import type { ScheduleBook } from "./schedule-book.js";

/**
 * The first time strictly after `after` that the schedule fires, in local time. `every`
 * schedules count from `after`, which is the previous run or the moment scheduling started.
 *
 * Clock changes follow cron's rules: a time the clock skips (02:30 when it jumps from 02:00 to
 * 03:00) fires once the clock has moved on, an hour later, and a time the clock passes twice
 * (02:30 when it goes back from 03:00 to 02:00) fires once, the first time.
 */
export function nextFireTime(schedule: Schedule, after: Date): Date {
  if ("every" in schedule) {
    return new Date(after.getTime() + schedule.every);
  }
  const days = new Set<Weekday>(schedule.days ?? weekdays);
  // A week and a day: a weekly schedule whose time today has passed fires in seven days.
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(after.getFullYear(), after.getMonth(), after.getDate() + offset);
    const weekday = weekdays[day.getDay()];
    if (weekday === undefined || !days.has(weekday)) continue;
    // Each time is checked, not only the first one later than `after`: on the day the clock
    // jumps forward, a skipped 02:30 becomes 03:30 and can come after a listed 03:15.
    const times = schedule.at
      .map((time) => {
        const [hours = 0, minutes = 0] = time.split(":").map(Number);
        // `Date` moves a skipped time forward by the jump and picks the first of a repeated one.
        return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes);
      })
      .filter((time) => time > after);
    if (times.length > 0) {
      return new Date(Math.min(...times.map((time) => time.getTime())));
    }
  }
  throw new Error("schedule has no valid times");
}

export interface SchedulerOptions {
  publish: (tick: ScheduleTick) => void;
  now?: () => Date;
  /**
   * Longest single wait. Re-checking at least this often keeps the schedule right after the
   * computer sleeps or its clock changes.
   */
  maxWaitMs?: number;
  /** When each routine last ran, so `every` schedules keep counting across restarts. */
  book?: ScheduleBook;
}

/**
 * A tick this much after its time is late, e.g. after the computer slept: the tick says when it
 * was due, so the agent can tell a morning briefing that runs at noon.
 */
export const lateAfterMs = 2 * 60_000;

export interface Scheduler {
  /** Replaces the routines being scheduled, keeping the next run of unchanged ones. */
  update(routines: readonly Routine[]): void;
  stop(): void;
  /** When each scheduled routine fires next. */
  upcoming(): Map<string, Date>;
}

/** Publishes `schedule_tick` events for enabled schedule routines. */
export function createScheduler(options: SchedulerOptions): Scheduler {
  const now = options.now ?? (() => new Date());
  const maxWaitMs = options.maxWaitMs ?? 60_000;
  const entries = new Map<string, { schedule: Schedule; key: string; next: Date }>();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  function arm(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (stopped || entries.size === 0) {
      return;
    }
    const soonest = Math.min(...[...entries.values()].map((entry) => entry.next.getTime()));
    const wait = Math.max(0, Math.min(soonest - now().getTime(), maxWaitMs));
    timer = setTimeout(fire, wait);
    timer.unref?.();
  }

  function fire(): void {
    const time = now();
    for (const [name, entry] of entries) {
      if (entry.next > time) continue;
      const due = entry.next;
      // Missed runs (for example while asleep) collapse into a single run.
      entry.next = nextFireTime(entry.schedule, time);
      options.book?.ran(name, time);
      options.publish({
        type: "schedule_tick",
        routine: name,
        at: time.toISOString(),
        ...(time.getTime() - due.getTime() >= lateAfterMs ? { due: due.toISOString() } : {}),
      });
    }
    arm();
  }

  /**
   * When a newly scheduled routine fires first. An `every` schedule counts from its last run,
   * even one before Varys started; if that time has passed, it fires at once, once.
   */
  function firstFire(name: string, schedule: Schedule, start: Date): Date {
    const last = "every" in schedule ? options.book?.lastRun(name) : undefined;
    // A last run in the future means the clock was turned back: count from now instead.
    return nextFireTime(schedule, last !== undefined && last <= start ? last : start);
  }

  return {
    update(routines) {
      const start = now();
      const seen = new Set<string>();
      for (const routine of routines) {
        if (!routine.enabled || routine.trigger.on !== "schedule") {
          continue;
        }
        const schedule = routine.trigger.schedule;
        const key = JSON.stringify(schedule);
        seen.add(routine.name);
        if (entries.get(routine.name)?.key !== key) {
          entries.set(routine.name, {
            schedule,
            key,
            next: firstFire(routine.name, schedule, start),
          });
        }
      }
      for (const name of entries.keys()) {
        if (!seen.has(name)) {
          entries.delete(name);
        }
      }
      arm();
    },

    stop() {
      stopped = true;
      arm();
    },

    upcoming() {
      return new Map([...entries].map(([name, entry]) => [name, entry.next]));
    },
  };
}
