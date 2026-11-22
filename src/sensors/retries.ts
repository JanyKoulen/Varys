// How a device Varys keeps reaching, such as a camera, a satellite or a program, says how it
// is doing: once when it first works, once when it stops, with why, and once when it is back.
// Between tries Varys waits longer each time it fails, up to a minute.

/** The first wait after a failure, doubled each time it fails again. */
export const RETRY_MS = 2000;
/** The longest wait between tries. */
export const MAX_RETRY_MS = 60_000;
/** A device that sends nothing for this long counts as stopped. */
export const STALL_MS = 20_000;

/** Why a device stopped, when it went quiet. */
export function quietFor(stallMs: number): string {
  return `nothing for ${Math.round(stallMs / 1000)} seconds`;
}

/** What the log says of a device, after its name: "camera on", "lost the picture". */
export interface RetryWords {
  on: string;
  back: string;
  lost: string;
  /** It failed before it ever worked. */
  never: string;
}

export interface Retries {
  readonly everWorked: boolean;
  /** It works: the next failure waits the shortest again, and the log hears it's on or back. */
  working(): void;
  /** It failed: the log hears why, the first time. Returns how long to wait before trying again. */
  failed(reason: string): number;
}

export function createRetries(options: {
  name: string;
  words: RetryWords;
  log: (line: string) => void;
  retryMs?: number | undefined;
  maxRetryMs?: number | undefined;
}): Retries {
  const { name, words, log } = options;
  const retryMs = options.retryMs ?? RETRY_MS;
  const maxRetryMs = options.maxRetryMs ?? MAX_RETRY_MS;
  let delay = retryMs;
  let everWorked = false;
  let reported = false;
  return {
    get everWorked() {
      return everWorked;
    },
    working() {
      delay = retryMs;
      if (!everWorked) log(`${name}: ${words.on}`);
      else if (reported) log(`${name}: ${words.back}`);
      everWorked = true;
      reported = false;
    },
    failed(reason) {
      if (!reported) {
        log(`${name}: ${everWorked ? words.lost : words.never} (${reason}); trying again`);
        reported = true;
      }
      const wait = delay;
      delay = Math.min(delay * 2, maxRetryMs);
      return wait;
    },
  };
}
