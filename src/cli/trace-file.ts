import { appendFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * A day's trace: everything `varys start` printed, plus what it leaves out of the terminal
 * without --verbose, such as what was heard, what the agent was asked, every tool it used and
 * its full answer. Kept on this computer only, for a week.
 */
export interface TraceFile {
  write(text: string): void;
  /** Today's file. */
  readonly path: string;
}

export interface TraceFileOptions {
  dir: string;
  now?: () => Date;
  keepDays?: number;
  /** Told once if the file can't be written; tracing then stops quietly. */
  onError?: (message: string) => void;
}

const prefix = "varys-";
const suffix = ".log";
/** What `varys start` logs when a live conversation opens; a conversation's trace starts here. */
export const conversationStartMarker = "heard Hey Varys on ";

function day(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${String(date.getDate()).padStart(2, "0")}`;
}

export function traceFilePath(dir: string, date: Date): string {
  return join(dir, `${prefix}${day(date)}${suffix}`);
}

export function createTraceFile(options: TraceFileOptions): TraceFile {
  const now = options.now ?? (() => new Date());
  const keepDays = options.keepDays ?? 7;
  let today = "";
  let broken = false;

  /** Deletes trace files older than `keepDays`. */
  const prune = (date: Date) => {
    const oldest = new Date(date);
    oldest.setDate(oldest.getDate() - keepDays + 1);
    const cutoff = `${prefix}${day(oldest)}${suffix}`;
    for (const name of readdirSync(options.dir)) {
      if (name.startsWith(prefix) && name.endsWith(suffix) && name < cutoff) {
        rmSync(join(options.dir, name), { force: true });
      }
    }
  };

  return {
    get path() {
      return traceFilePath(options.dir, now());
    },
    write(text) {
      if (broken) return;
      const date = now();
      try {
        if (day(date) !== today) {
          mkdirSync(options.dir, { recursive: true, mode: 0o700 });
          today = day(date);
          prune(date);
        }
        appendFileSync(traceFilePath(options.dir, date), `${text}\n`, { mode: 0o600 });
      } catch (error) {
        broken = true;
        options.onError?.(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

/**
 * The last conversation in a trace: from the last time "Hey Varys" was heard, or the last
 * `fallbackLines` lines if there was no conversation.
 */
export function lastConversation(text: string, fallbackLines = 100): string {
  const lines = text.replace(/\n$/, "").split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    if (lines[index]?.includes(conversationStartMarker)) {
      return lines.slice(index).join("\n");
    }
  }
  return lines.slice(-fallbackLines).join("\n");
}

export async function readTrace(dir: string, date: Date): Promise<string | undefined> {
  try {
    return await readFile(traceFilePath(dir, date), "utf8");
  } catch {
    return undefined;
  }
}
