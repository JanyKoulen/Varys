import type { ActivityEntry, TimelineKind } from "../console/protocol.js";

export type { ActivityEntry, TimelineKind };

/** What else the console shows with a line: its kind, and how to reopen its agent session. */
export interface ActivityDetail {
  kind?: TimelineKind;
  resume?: string;
}

/** Recent things Varys did or noticed, shown in the console. Kept in memory only. */
export interface ActivityLog {
  add(text: string, detail?: ActivityDetail, at?: Date): void;
  entries(): ActivityEntry[];
  /** When each line of a kind happened, for longer than the entries are kept: the day's tape. */
  marks(): { at: number; kind: TimelineKind }[];
  onChange(listener: () => void): () => void;
}

export const ACTIVITY_LIMIT = 50;
/** Marks kept for the day's tape: a busy day, not a week. */
export const MARK_LIMIT = 2000;
const MAX_TEXT = 500;

export function createActivityLog(now: () => Date = () => new Date()): ActivityLog {
  const entries: ActivityEntry[] = [];
  const marks: { at: number; kind: TimelineKind }[] = [];
  const listeners = new Set<() => void>();
  return {
    add(text, detail = {}, at = now()) {
      entries.push({
        at: at.toISOString(),
        text: text.slice(0, MAX_TEXT),
        ...(detail.kind === undefined ? {} : { kind: detail.kind }),
        ...(detail.resume === undefined ? {} : { resume: detail.resume.slice(0, MAX_TEXT) }),
      });
      entries.splice(0, Math.max(0, entries.length - ACTIVITY_LIMIT));
      if (detail.kind !== undefined) {
        marks.push({ at: at.getTime(), kind: detail.kind });
        marks.splice(0, Math.max(0, marks.length - MARK_LIMIT));
      }
      for (const listener of listeners) listener();
    },
    entries: () => [...entries],
    marks: () => marks.map((mark) => ({ ...mark })),
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
