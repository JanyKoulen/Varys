import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writePrivateFileSync } from "../core/files.js";
import type { VarysPaths } from "../core/paths.js";
import { errorMessage } from "../core/unknown.js";

/**
 * When each scheduled routine last ran, kept across restarts of Varys, as systemd keeps a
 * timer's last trigger with `Persistent=true`: an `every: 1d` routine then counts from its last
 * run, rather than starting over (and never running) each time Varys restarts within a day.
 */
export interface ScheduleBook {
  lastRun(routine: string): Date | undefined;
  ran(routine: string, at: Date): void;
}

export interface ScheduleBookOptions {
  /** A JSON file, e.g. ~/.varys/schedule.json. */
  file: string;
  /** Told when the file can't be written. */
  warn?: (line: string) => void;
}

/** Varys's own data, not something the user edits: next to day-session.json. */
export function scheduleBookFile(paths: Pick<VarysPaths, "home">): string {
  return join(paths.home, "schedule.json");
}

const bookSchema = z.object({ lastRuns: z.record(z.string(), z.iso.datetime({ offset: true })) });

function read(file: string): Map<string, Date> {
  try {
    const parsed = bookSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) {
      return new Map(
        Object.entries(parsed.data.lastRuns).map(([name, at]) => [name, new Date(at)]),
      );
    }
  } catch {
    // No file yet, or one that isn't JSON: every schedule starts counting now.
  }
  return new Map();
}

/** A schedule book in a small JSON file, read once and written whole after every run. */
export function createScheduleBook(options: ScheduleBookOptions): ScheduleBook {
  const lastRuns = read(options.file);
  return {
    lastRun: (routine) => lastRuns.get(routine),
    ran(routine, at) {
      lastRuns.set(routine, at);
      const contents = Object.fromEntries(
        [...lastRuns].map(([name, time]) => [name, time.toISOString()]),
      );
      try {
        writePrivateFileSync(options.file, `${JSON.stringify({ lastRuns: contents }, null, 2)}\n`);
      } catch (error) {
        const message = errorMessage(error);
        options.warn?.(`could not save when schedules last ran: ${message}`);
      }
    },
  };
}
