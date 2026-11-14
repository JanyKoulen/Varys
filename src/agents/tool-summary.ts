import { recordOrEmpty } from "../core/unknown.js";

const maxSummary = 160;

/** Input fields that say best what a call does, in order of preference. */
const telling = [
  "command",
  "file_path",
  "path",
  "pattern",
  "url",
  "query",
  "text",
  "question",
  "to",
  "description",
];

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= maxSummary ? flat : `${flat.slice(0, maxSummary - 1).trimEnd()}…`;
}

/**
 * A short line saying what a tool call does, for the trace: the command for a shell call, the
 * file for a read or edit, otherwise the call's input as compact JSON. Undefined without input.
 */
export function summarizeToolInput(input: unknown): string | undefined {
  if (typeof input === "string") return input.trim() === "" ? undefined : clip(input);
  if (typeof input !== "object" || input === null) return undefined;
  const record = recordOrEmpty(input);
  for (const key of telling) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return clip(value);
  }
  const json = JSON.stringify(input);
  return json === "{}" ? undefined : clip(json);
}
