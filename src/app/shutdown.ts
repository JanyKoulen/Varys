import { errorMessage } from "../core/unknown.js";

// How `varys start` ends: what it started is closed in the reverse order, and Ctrl+C, SIGTERM
// or a closed terminal window asks for that rather than ending the process on the spot.

export interface Shutdown {
  /** Closes `what` on the way out. Returns a function that drops the step, for a part that takes it over. */
  defer(what: string, close: () => unknown): () => void;
  /** Runs every step, newest first; one that fails is reported, and the rest still run. */
  run(): Promise<void>;
}

/**
 * What Varys has started, to close again in the reverse order. One way out, whether Varys stops
 * or a step of its start fails, so a failed start leaves nothing running either.
 */
export function createShutdown(warn: (line: string) => void): Shutdown {
  const steps: { what: string; close: () => unknown }[] = [];
  return {
    defer(what, close) {
      const step = { what, close };
      steps.push(step);
      return () => {
        const index = steps.indexOf(step);
        if (index !== -1) steps.splice(index, 1);
      };
    },
    async run() {
      for (const step of steps.splice(0).reverse()) {
        try {
          await step.close();
        } catch (error) {
          warn(`Could not stop ${step.what}: ${errorMessage(error)}`);
        }
      }
    },
  };
}

export interface StopSignals {
  /** Resolves on the first Ctrl+C, SIGTERM or SIGHUP. */
  stopping: Promise<void>;
  /** Stops listening: a second Ctrl+C is Node's again, and ends a stop that hangs. */
  release(): void;
}

/**
 * Listens for the signals that stop Varys, so a stop is a clean one: without a listener, Ctrl+C
 * or closing the window ends the process before Varys stops what it started. SIGHUP: its
 * terminal window closed, which Node answers by ending the process on the spot.
 */
export function listenForStop(): StopSignals {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  let stopSignal = () => {};
  const stopping = new Promise<void>((resolve) => {
    stopSignal = () => resolve();
    for (const signal of signals) process.on(signal, stopSignal);
  });
  return {
    stopping,
    release: () => {
      for (const signal of signals) process.off(signal, stopSignal);
    },
  };
}
