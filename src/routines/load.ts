import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { parseRoutine, type Routine } from "./routine.js";

export interface RoutineProblem {
  file: string;
  errors: string[];
}

export interface LoadedRoutines {
  routines: Routine[];
  problems: RoutineProblem[];
}

/** Far more than any routine needs (its instructions stop at 8000 characters). */
export const maxRoutineFileBytes = 64 * 1024;

function reason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EISDIR") return "is a folder, not a file";
  if (code === "EACCES" || code === "EPERM") return "can't be read: permission denied";
  return `can't be read: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Loads every `*.md` file in the folder, in file-name order. A missing folder means no
 * routines. One file never stops the rest: a file that can't be read is a problem for that file,
 * and one removed while the folder is read is simply gone. Hidden files, such as the `._` copies
 * macOS leaves on some drives, are not routines.
 */
export async function loadRoutines(directory: string): Promise<LoadedRoutines> {
  let files: string[];
  try {
    files = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { routines: [], problems: [] };
    }
    throw error;
  }

  const routines: Routine[] = [];
  const problems: RoutineProblem[] = [];
  const names = files.filter((name) => extname(name) === ".md" && !name.startsWith(".")).sort();
  for (const file of names) {
    const path = join(directory, file);
    let text: string;
    try {
      const { size } = await stat(path);
      if (size > maxRoutineFileBytes) {
        problems.push({
          file,
          errors: [`is ${Math.ceil(size / 1024)} KB; a routine fits in 64 KB`],
        });
        continue;
      }
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      problems.push({ file, errors: [reason(error)] });
      continue;
    }
    const result = parseRoutine(basename(file, ".md"), text);
    if (result.ok) {
      routines.push(result.routine);
    } else {
      problems.push({ file, errors: result.errors });
    }
  }
  return { routines, problems };
}
