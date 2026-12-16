import { type ChildProcess, type ExecFileException, execFile } from "node:child_process";
import { defined } from "./defined.js";

// Running a short program to its end and reading what it printed, e.g. `ps`, `osascript` or
// `xdotool`: one way for every part. A failure says why in one line, the first its program wrote
// to stderr, and keeps Node's code, so `errorCode(error) === "ENOENT"` tells a program that isn't
// installed. Programs that keep running (the audio and camera helpers, ffmpeg) are started on
// their own instead.

export interface RunOptions {
  /** Stops the program after this many milliseconds; it may run on without one. */
  timeout?: number;
  /** The most it may print, in bytes: Node's 1 MiB without one. */
  maxBuffer?: number;
  /** Stops the program, which then rejects with Node's own AbortError once it has exited. */
  signal?: AbortSignal;
  /** Opens no console window for it on Windows. */
  windowsHide?: boolean;
}

/** A program that couldn't start, failed or was stopped, with what it printed. */
export class ProgramError extends Error {
  /** Node's code when the program couldn't run, e.g. "ENOENT" where it isn't installed. */
  readonly code: string | undefined;
  /** The code it exited with, when it ran and failed. */
  readonly exitCode: number | undefined;
  readonly stdout: string;
  readonly stderr: string;

  constructor(program: string, error: ExecFileException, stdout: string, stderr: string) {
    super(why(program, error, stderr), { cause: error });
    this.name = "ProgramError";
    this.code = typeof error.code === "string" ? error.code : undefined;
    this.exitCode = typeof error.code === "number" ? error.code : undefined;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

/** The longest a failure's line from stderr is kept. */
const maxLine = 300;

function firstLine(text: string): string | undefined {
  const line = text
    .split("\n")
    .map((each) => each.trim())
    .find((each) => each !== "");
  return line === undefined || line.length <= maxLine ? line : `${line.slice(0, maxLine)}…`;
}

function why(program: string, error: ExecFileException, stderr: string): string {
  if (error.killed === true && error.code === null) return `${program} took too long`;
  return (
    firstLine(stderr) ??
    (typeof error.code === "number"
      ? `${program} exited with code ${error.code}`
      : (firstLine(error.message) ?? `${program} failed`))
  );
}

function failure(program: string, error: ExecFileException, stdout: string, stderr: string) {
  return error.name === "AbortError" ? error : new ProgramError(program, error, stdout, stderr);
}

/**
 * Calls `settle` once the program has gone. Node answers an abort as soon as it has sent the
 * signal, while the program may still be running and holding its files open.
 */
function onceGone(child: ChildProcess, error: ExecFileException | null, settle: () => void) {
  if (error?.name !== "AbortError" || child.exitCode !== null || child.signalCode !== null) {
    settle();
  } else {
    child.once("exit", settle);
  }
}

/** Runs `program` to its end and resolves with what it printed; rejects with a ProgramError. */
export function runProgram(
  program: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(program, [...args], defined(options), (error, stdout, stderr) =>
      onceGone(child, error, () =>
        error === null ? resolve(stdout) : reject(failure(program, error, stdout, stderr)),
      ),
    );
  });
}

/** Runs `program` to its end and resolves with the bytes it printed, e.g. a picture. */
export function runProgramBytes(
  program: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      program,
      [...args],
      { ...defined(options), encoding: "buffer" },
      (error, stdout, stderr) =>
        onceGone(child, error, () =>
          error === null
            ? resolve(stdout)
            : reject(failure(program, error, stdout.toString(), stderr.toString())),
        ),
    );
  });
}
