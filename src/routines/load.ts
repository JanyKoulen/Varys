import { readdir, readFile } from "node:fs/promises";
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

/** Loads every `*.md` file in the folder. A missing folder means no routines. */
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
  for (const file of files.filter((name) => extname(name) === ".md").sort()) {
    const text = await readFile(join(directory, file), "utf8");
    const result = parseRoutine(basename(file, ".md"), text);
    if (result.ok) {
      routines.push(result.routine);
    } else {
      problems.push({ file, errors: result.errors });
    }
  }
  return { routines, problems };
}
