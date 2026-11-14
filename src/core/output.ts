/**
 * Where a command writes for the person running it, one line per call: `out` for what it
 * reports, `err` for what went wrong, so a script can tell the two apart.
 */
export interface Output {
  out: (line: string) => void;
  err: (line: string) => void;
}

/**
 * A command was called wrongly, e.g. with an option it doesn't have. It exits with 2 and points
 * to the command's help, where any other error exits with 1.
 */
export class UsageError extends Error {
  override name = "UsageError";
}
