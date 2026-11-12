import { canonical } from "./approve.js";

// Steps auto mode stopped in a session, and what the user said about them out loud. A yes lets
// that exact step through once, on Claude's retry right after; a no, or no answer, keeps Varys
// from asking about the next step that session gets stopped on, until the user talks to it
// again. Kept in Varys's memory only: nothing on disk can let a step through.

/** How long a yes waits for Claude's retry, which comes seconds after the hook answers. */
export const retryWindowMs = 2 * 60_000;
/** How long Varys stays quiet about a session's stopped steps after a no or no answer. */
export const quietMs = 2 * 60_000;

export interface StoppedStep {
  sessionId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
}

export interface StoppedSteps {
  /** The user said yes out loud to a step auto mode stopped: its retry may run, once. */
  allow(step: StoppedStep): void;
  /** Whether this call is the retry of a step the user allowed. Uses the yes up. */
  take(step: StoppedStep): boolean;
  /** The user said no, or nothing: don't ask about this session's stopped steps for a while. */
  hush(sessionId: string): void;
  hushed(sessionId: string): boolean;
  /** The user spoke to the session again, so a step it is stopped on next is asked about. */
  unhush(sessionId: string): void;
  /** Whether any yes still waits for its retry. */
  waiting(): boolean;
}

/**
 * The same step, as far as what it does goes: a Bash call's description is Claude's own words
 * about the command and may change when it tries again.
 */
function stepKey({ sessionId, toolName, toolInput }: StoppedStep): string {
  const { description: _, ...rest } = toolInput;
  return `${sessionId}\n${toolName}\n${canonical(toolName === "Bash" ? rest : toolInput)}`;
}

export function createStoppedSteps(
  options: {
    now?: () => number;
    /** Told when the first yes starts waiting and when the last one is used up or gone. */
    onWaiting?: (waiting: boolean) => void;
  } = {},
): StoppedSteps {
  const now = options.now ?? Date.now;
  const allowed = new Map<string, number>();
  const quiet = new Map<string, number>();
  let wasWaiting = false;

  function prune(): void {
    const at = now();
    for (const [key, until] of allowed) if (until <= at) allowed.delete(key);
    for (const [key, until] of quiet) if (until <= at) quiet.delete(key);
    const waiting = allowed.size > 0;
    if (waiting !== wasWaiting) {
      wasWaiting = waiting;
      options.onWaiting?.(waiting);
    }
  }

  return {
    allow(step) {
      allowed.set(stepKey(step), now() + retryWindowMs);
      quiet.delete(step.sessionId);
      prune();
    },
    take(step) {
      prune();
      const key = stepKey(step);
      const found = allowed.delete(key);
      prune();
      return found;
    },
    hush(sessionId) {
      quiet.set(sessionId, now() + quietMs);
    },
    hushed(sessionId) {
      prune();
      return quiet.has(sessionId);
    },
    unhush(sessionId) {
      quiet.delete(sessionId);
    },
    waiting() {
      prune();
      return allowed.size > 0;
    },
  };
}
