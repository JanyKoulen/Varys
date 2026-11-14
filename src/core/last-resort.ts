import { errorMessage } from "./unknown.js";

/** The parts of `process` the guard uses; a stand-in in tests. */
export interface GuardedProcess {
  on(
    event: "unhandledRejection" | "uncaughtException",
    listener: (error: unknown) => void,
  ): unknown;
  off(
    event: "unhandledRejection" | "uncaughtException",
    listener: (error: unknown) => void,
  ): unknown;
  exit(code: number): never;
}

export interface GuardOptions {
  /** Writes one line where the user and `varys trace` will see it. */
  log: (line: string) => void;
  process?: GuardedProcess;
  now?: () => number;
}

/** The same failure is written again at most this often, so a failing loop can't fill the trace. */
const repeatEveryMs = 60_000;

/**
 * The last line of defence for a Varys that runs for days, following Node's advice on these
 * events. A promise that failed with nothing waiting on it is written down and Varys keeps
 * running: no code was cut off half way. An exception nothing caught did cut code off half way,
 * so what Varys holds may be broken; it is written down and Varys stops, rather than run on in
 * a state nothing expected. Returns a function that takes the guard away again.
 */
export function guardProcess(options: GuardOptions): () => void {
  const target = options.process ?? process;
  const now = options.now ?? Date.now;
  const lastWritten = new Map<string, number>();

  const rejected = (reason: unknown) => {
    const message = errorMessage(reason);
    const last = lastWritten.get(message);
    if (last !== undefined && now() - last < repeatEveryMs) return;
    lastWritten.set(message, now());
    options.log(
      `Something failed with nothing to catch it; Varys keeps running: ${detail(reason)}`,
    );
  };
  const thrown = (error: unknown) => {
    options.log(`Varys stopped on an error nothing caught: ${detail(error)}`);
    target.exit(1);
  };

  target.on("unhandledRejection", rejected);
  target.on("uncaughtException", thrown);
  return () => {
    target.off("unhandledRejection", rejected);
    target.off("uncaughtException", thrown);
  };
}

/** The error with where it happened, for whoever reads the trace. */
function detail(error: unknown): string {
  return error instanceof Error && error.stack !== undefined ? error.stack : errorMessage(error);
}
