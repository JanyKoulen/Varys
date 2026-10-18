import type { ScheduleTick } from "../core/events.js";
import type { Routine, Schedule, Weekday } from "./routine.js";
import { weekdays } from "./routine.js";

/**
 * The first time strictly after `after` that the schedule fires, in local time. `every`
 * schedules count from `after`, which is the previous run or the moment scheduling started.
 */
export function nextFireTime(schedule: Schedule, after: Date): Date {
  if ("every" in schedule) {
    return new Date(after.getTime() + schedule.every);
  }
  const days = new Set<Weekday>(schedule.days ?? weekdays);
  for (let offset = 0; offset <= 7; offset++) {
    for (const time of schedule.at) {
      const [hours = 0, minutes = 0] = time.split(":").map(Number);
      const candidate = new Date(
        after.getFullYear(),
        after.getMonth(),
        after.getDate() + offset,
        hours,
        minutes,
      );
      const weekday = weekdays[candidate.getDay()];
      if (candidate > after && weekday !== undefined && days.has(weekday)) {
        return candidate;
      }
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
}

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
      if (entry.next <= time) {
        // Missed runs (for example while asleep) collapse into a single run.
        entry.next = nextFireTime(entry.schedule, time);
        options.publish({ type: "schedule_tick", routine: name, at: time.toISOString() });
      }
    }
    arm();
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
          entries.set(routine.name, { schedule, key, next: nextFireTime(schedule, start) });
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
