/** Calls `listener` when the page may have its network back; returns how to stop. */
export type Wakeups = (listener: () => void) => () => void;

export interface RetryOptions {
  /** The first wait after a drop. */
  firstMs: number;
  /** The longest wait; each failed attempt doubles the wait up to it. */
  maxMs: number;
  /** When to try at once rather than wait, such as the page's network coming back. */
  wakeups: Wakeups;
  /** 0 to 1; for tests. */
  random?: () => number;
}

export interface Retry {
  /** The connection dropped or an attempt failed: try again after a wait. */
  schedule(): void;
  /** The connection works: the next drop starts again from the first wait. */
  succeeded(): void;
  /** No more attempts. */
  stop(): void;
}

/**
 * Tries a dropped connection again: soon at first, then less and less often, each wait cut by a
 * random part so many pages don't all come back at the same moment (exponential backoff with
 * jitter). A page that comes back online or into view tries at once instead of waiting out a
 * long wait.
 */
export function createRetry(attempt: () => void, options: RetryOptions): Retry {
  const random = options.random ?? Math.random;
  let delay = options.firstMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopWakeups: (() => void) | undefined;

  const fire = () => {
    stopWakeups?.();
    stopWakeups = undefined;
    clearTimeout(timer);
    timer = undefined;
    attempt();
  };

  return {
    schedule() {
      if (timer !== undefined) return;
      // Between half and all of the wait.
      timer = setTimeout(fire, delay * (0.5 + random() * 0.5));
      delay = Math.min(delay * 2, options.maxMs);
      stopWakeups ??= options.wakeups(fire);
    },
    succeeded() {
      delay = options.firstMs;
    },
    stop() {
      clearTimeout(timer);
      timer = undefined;
      stopWakeups?.();
      stopWakeups = undefined;
    },
  };
}
