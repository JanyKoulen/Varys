import { varysToolName } from "../core/varys-tools.js";

// A spoken request's turn has a time limit, so an agent that hangs doesn't keep the user
// waiting. A watch in the turn waits on the user, who may be showing the agent a task, not on
// the agent: it starts the time over, so a long showing that takes a second watch isn't cut off.
// A cap on the whole turn keeps a loop of watches from running forever.

/** The longest a turn runs in all, however often a watch starts its time over. */
export const longestTurnMs = 30 * 60_000;

export interface TurnTimer {
  /** Starts the turn's time over, as far as the cap allows. */
  restart(): void;
  clear(): void;
}

/** Calls `onTimeout` once the turn has run `timeoutMs`, counted from its last restart. */
export function startTurnTimer(timeoutMs: number, onTimeout: () => void): TurnTimer {
  // A turn given longer than the cap keeps its time: the cap only limits restarts.
  const cap = Date.now() + Math.max(timeoutMs, longestTurnMs);
  let timer = setTimeout(onTimeout, timeoutMs);
  return {
    restart() {
      clearTimeout(timer);
      timer = setTimeout(onTimeout, Math.max(0, Math.min(timeoutMs, cap - Date.now())));
    },
    clear: () => clearTimeout(timer),
  };
}

/** Whether the agent's use of this tool starts the turn's time over: Varys's watch. */
export function restartsTurn(tool: string): boolean {
  return varysToolName(tool) === "watch";
}
