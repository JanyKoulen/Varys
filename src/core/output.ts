/**
 * Where a command writes for the person running it, one line per call: `out` for what it
 * reports, `err` for what went wrong, so a script can tell the two apart.
 */
export interface Output {
  out: (line: string) => void;
  err: (line: string) => void;
}
