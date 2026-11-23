import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import * as z from "zod/mini";
import type { AgentUsage, UsageDay } from "../console/protocol.js";
import { writePrivateFile } from "../core/files.js";
import type { TokenUsage } from "../core/providers.js";
import { errorCode, errorMessage } from "../core/unknown.js";

// How many tokens each agent used per day, kept for the console's token table.

const storeFile = z.object({
  version: z.literal(1),
  days: z.array(
    z.object({
      date: z.string(),
      agents: z.array(
        z.object({
          agent: z.string(),
          runs: z.number(),
          inputTokens: z.number(),
          cachedTokens: z.number(),
          outputTokens: z.number(),
        }),
      ),
    }),
  ),
});

/** Tokens used per agent per day by the runs Varys starts, kept in a small file. */
export interface UsageLog {
  /** Counts one run; a run that reported no usage still counts as a run. */
  record(agent: string, usage: TokenUsage | undefined, at?: Date): void;
  /** Newest day first. */
  days(): UsageDay[];
  onChange(listener: () => void): () => void;
  /** Resolves once every write started so far has finished. */
  flush(): Promise<void>;
}

export const USAGE_DAYS = 14;

/** The local calendar day, e.g. "2026-10-21", since "today" means the user's day. */
export function localDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

async function readDays(path: string): Promise<UsageDay[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
  try {
    const parsed = storeFile.safeParse(JSON.parse(text));
    // Only counters live here, so an unreadable file just starts the counts again.
    return parsed.success ? parsed.data.days : [];
  } catch {
    return [];
  }
}

export async function openUsageLog(
  path: string,
  options: { now?: () => Date; log?: (line: string) => void } = {},
): Promise<UsageLog> {
  const now = options.now ?? (() => new Date());
  let days = await readDays(path);
  const listeners = new Set<() => void>();
  let writing: Promise<void> = Promise.resolve();

  const persist = () => {
    const contents = `${JSON.stringify({ version: 1, days }, null, 2)}\n`;
    writing = writing
      .then(async () => {
        await mkdir(dirname(path), { recursive: true });
        await writePrivateFile(path, contents);
      })
      .catch((error: unknown) => {
        options.log?.(`could not save token use: ${errorMessage(error)}`);
      });
  };

  return {
    record(agent, usage, at = now()) {
      const date = localDate(at);
      let day = days.find((entry) => entry.date === date);
      if (day === undefined) {
        day = { date, agents: [] };
        days = [day, ...days].sort((a, b) => b.date.localeCompare(a.date)).slice(0, USAGE_DAYS);
      }
      let counts: AgentUsage | undefined = day.agents.find((entry) => entry.agent === agent);
      if (counts === undefined) {
        counts = { agent, runs: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
        day.agents.push(counts);
      }
      counts.runs += 1;
      counts.inputTokens += usage?.inputTokens ?? 0;
      counts.cachedTokens += usage?.cachedTokens ?? 0;
      counts.outputTokens += usage?.outputTokens ?? 0;
      persist();
      for (const listener of listeners) listener();
    },
    days: () => days.map((day) => ({ date: day.date, agents: day.agents.map((a) => ({ ...a })) })),
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    flush: () => writing,
  };
}
