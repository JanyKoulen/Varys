import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFileSync } from "../core/files.js";
import type { VarysPaths } from "../core/paths.js";
import { errorMessage, isRecord } from "../core/unknown.js";

/**
 * Today's conversation with Varys, as last saved: which agent session holds it, and what that
 * session has been given, so a restart of Varys carries on where it left off.
 */
export interface SavedDay {
  /** The day it belongs to, e.g. "2026-11-11". */
  day: string;
  /** The agent the session belongs to; another agent can't resume it. */
  agent: string;
  sessionId: string;
  /** Turns since the session was last given the conversation's full rules; unset if never. */
  briefTurns?: number;
  /** A fingerprint of the profile the session was given last. */
  profile?: string;
  /** How much the session held after its last turn, in tokens, when the agent said. */
  contextTokens?: number;
  /** Where the session shows in the user's list of chats, e.g. the Claude app, if it does. */
  shown?: { id: string; url: string; name: string };
  /**
   * The user moved the session into the Claude desktop app, which runs it from then on: Varys
   * carries the day on in a copy of it.
   */
  handedOver?: boolean;
}

/** Where the day's conversation is kept between runs of Varys, and when a day starts. */
export interface DayBook {
  /** The day a moment belongs to, as YYYY-MM-DD in local time. */
  dayOf(at: number): string;
  /** When the day `at` belongs to ends, and the next one's conversation starts. */
  endOf(at: number): number;
  /** The conversation as last saved, if any. */
  saved(): SavedDay | undefined;
  save(day: SavedDay): void;
}

export interface DayBookOptions {
  /** A JSON file, e.g. ~/.varys/day-session.json. */
  file: string;
  /** The hour a new day starts, in local time: talking past midnight is still the same day. */
  startHour?: number;
  /** Told when the file can't be written. */
  warn?: (line: string) => void;
}

/** Where Varys keeps today's conversation: with its own data, not in the general folder. */
export function dayBookFile(paths: Pick<VarysPaths, "home">): string {
  return join(paths.home, "day-session.json");
}

/** The name today's conversation has in the user's list of chats: "Varys, Thursday Nov 12". */
export function dayChatName(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  const at = new Date(year ?? 1970, (month ?? 1) - 1, date ?? 1);
  const weekday = new Intl.DateTimeFormat("en-US", { weekday: "long" }).format(at);
  const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(at);
  return `Varys, ${weekday} ${monthDay}`;
}

function isShown(value: unknown): value is SavedDay["shown"] {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  const record = value;
  return (
    typeof record.id === "string" &&
    record.id !== "" &&
    typeof record.url === "string" &&
    /^https:\/\//.test(record.url) &&
    typeof record.name === "string"
  );
}

function isSavedDay(value: unknown): value is SavedDay {
  if (!isRecord(value)) return false;
  const record = value;
  return (
    typeof record.day === "string" &&
    typeof record.agent === "string" &&
    typeof record.sessionId === "string" &&
    record.sessionId !== "" &&
    (record.briefTurns === undefined || typeof record.briefTurns === "number") &&
    (record.profile === undefined || typeof record.profile === "string") &&
    (record.contextTokens === undefined || typeof record.contextTokens === "number") &&
    (record.handedOver === undefined || typeof record.handedOver === "boolean") &&
    isShown(record.shown)
  );
}

/** A day book in a small JSON file, written whole each time so it is never half there. */
export function createDayBook(options: DayBookOptions): DayBook {
  const startHour = options.startHour ?? 4;
  /**
   * The calendar day `at` belongs to: before `startHour` on the clock, the day before. By the
   * clock's hours, not by `startHour` hours of time, which a clock change makes one more or less.
   */
  const shifted = (at: number) => {
    const date = new Date(at);
    const before = date.getHours() < startHour ? 1 : 0;
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() - before);
  };
  return {
    dayOf(at) {
      const date = shifted(at);
      const month = String(date.getMonth() + 1).padStart(2, "0");
      const day = String(date.getDate()).padStart(2, "0");
      return `${date.getFullYear()}-${month}-${day}`;
    },
    endOf(at) {
      const date = shifted(at);
      // Local time, so a day with a clock change is still one day.
      return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, startHour).getTime();
    },
    saved() {
      try {
        const parsed: unknown = JSON.parse(readFileSync(options.file, "utf8"));
        return isSavedDay(parsed) ? parsed : undefined;
      } catch {
        return undefined;
      }
    },
    save(day) {
      try {
        writePrivateFileSync(options.file, `${JSON.stringify(day, null, 2)}\n`);
      } catch (error) {
        const message = errorMessage(error);
        options.warn?.(`could not save today's conversation: ${message}`);
      }
    },
  };
}
