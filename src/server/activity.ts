export interface ActivityEntry {
  at: string;
  text: string;
}

/** Recent things Varys did or noticed, shown in the console. Kept in memory only. */
export interface ActivityLog {
  add(text: string, at?: Date): void;
  entries(): ActivityEntry[];
  onChange(listener: () => void): () => void;
}

export const ACTIVITY_LIMIT = 50;
const MAX_TEXT = 500;

export function createActivityLog(now: () => Date = () => new Date()): ActivityLog {
  const entries: ActivityEntry[] = [];
  const listeners = new Set<() => void>();
  return {
    add(text, at = now()) {
      entries.push({ at: at.toISOString(), text: text.slice(0, MAX_TEXT) });
      entries.splice(0, Math.max(0, entries.length - ACTIVITY_LIMIT));
      for (const listener of listeners) listener();
    },
    entries: () => [...entries],
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
