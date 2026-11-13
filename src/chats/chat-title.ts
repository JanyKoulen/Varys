import { open } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";

/** How much of each end of a transcript is read for the title. */
const edgeBytes = 64 * 1024;
const maxTitle = 80;

/**
 * The title a Claude Code chat has in its list of sessions and in the Claude app, from lines of
 * its transcript: the name it was given (by `/rename`, the app, or `--name`), else the one Claude
 * Code made up for it. Title lines repeat as the chat goes on; the last one counts.
 */
export function titleIn(lines: string): string | undefined {
  let given: string | undefined;
  let made: string | undefined;
  for (const line of lines.split("\n")) {
    if (!line.includes('"custom-title"') && !line.includes('"ai-title"')) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      // A line cut where the part read begins or ends.
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    const { type, customTitle, aiTitle } = entry as Record<string, unknown>;
    if (type === "custom-title" && typeof customTitle === "string") given = customTitle;
    if (type === "ai-title" && typeof aiTitle === "string") made = aiTitle;
  }
  const title = (given?.trim() ? given : made)?.replace(/\s+/g, " ").trim();
  return title === undefined || title === "" ? undefined : title.slice(0, maxTitle);
}

/**
 * The chat's title from its transcript, reading only the start and the end of a long one, so a
 * hook stays quick. Undefined when it has none yet or can't be read.
 */
export async function readChatTitle(transcript: string): Promise<string | undefined> {
  if (!isAbsolute(transcript) || extname(transcript) !== ".jsonl") return undefined;
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(transcript, "r");
    const { size } = await file.stat();
    const read = async (from: number, length: number) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = (await file?.read(buffer, 0, length, from)) ?? { bytesRead: 0 };
      return buffer.subarray(0, bytesRead).toString("utf8");
    };
    const text =
      size <= 2 * edgeBytes
        ? await read(0, size)
        : `${await read(0, edgeBytes)}\n${await read(size - edgeBytes, edgeBytes)}`;
    return titleIn(text);
  } catch {
    return undefined;
  } finally {
    await file?.close().catch(() => {});
  }
}
