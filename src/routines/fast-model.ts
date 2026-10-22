import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { parseRoutine } from "./routine.js";

/**
 * Adds `model: haiku` to a walk-in routine that setup copied before the starter had it, so the
 * greeting's run is quick without the user editing the file. Only a `person_entered` routine
 * for Claude Code that names no model is changed, and only the front matter gets one line.
 * Returns whether the file changed.
 */
export async function addFastModel(file: string): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return false;
  }
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(newline);
  if (lines[0]?.trim() !== "---") return false;
  const end = lines.indexOf("---", 1);
  if (end === -1) return false;
  const front = lines.slice(1, end);
  const key = (name: string) => front.find((line) => new RegExp(`^${name}\\s*:`).test(line));
  if (key("model") !== undefined) return false;
  if (!/^on\s*:\s*["']?person_entered["']?\s*(#.*)?$/.test(key("on") ?? "")) return false;
  const agent = key("agent");
  if (agent !== undefined && !/^agent\s*:\s*["']?claude-code["']?\s*(#.*)?$/.test(agent)) {
    return false;
  }

  const updated = [...lines.slice(0, end), "model: haiku", ...lines.slice(end)].join(newline);
  const parsed = parseRoutine(basename(file, extname(file)), updated);
  if (!parsed.ok || parsed.routine.model !== "haiku") return false;
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, updated, { mode: (await stat(file)).mode & 0o777 });
  await rename(temporary, file);
  return true;
}
