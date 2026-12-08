import type { z } from "zod";
import { isRecord } from "./unknown.js";

/**
 * Settings read with `schema`, leaving out any it doesn't know, e.g. one a later Varys dropped
 * or a word misspelt by hand: one unknown setting shouldn't keep Varys from starting until
 * someone edits the file. Returns what the schema made of the rest, and where each setting left
 * out was, e.g. `conversation.quietSecond`, so they can be named.
 */
export function parseKnownSettings<T>(
  schema: z.ZodType<T>,
  raw: unknown,
): { result: z.ZodSafeParseResult<T>; ignored: string[] } {
  const first = schema.safeParse(raw);
  const unknown = first.error?.issues.filter((issue) => issue.code === "unrecognized_keys") ?? [];
  if (unknown.length === 0) return { result: first, ignored: [] };
  const known = structuredClone(raw);
  const ignored: string[] = [];
  for (const issue of unknown) {
    let holder: unknown = known;
    for (const key of issue.path) {
      holder = typeof holder === "object" && holder !== null ? Reflect.get(holder, key) : undefined;
    }
    if (!isRecord(holder)) continue;
    for (const key of issue.keys) {
      delete holder[key];
      ignored.push([...issue.path, key].join("."));
    }
  }
  return { result: schema.safeParse(known), ignored };
}
