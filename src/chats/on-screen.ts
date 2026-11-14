// Whether the user sees a chat's answer on screen when its turn ends, from what Varys can tell
// about the computer: if the app the chat runs in is in front, whether the user faces the
// computer's own camera, and how long the keyboard and mouse have been still. When they don't
// see it, Varys says it. Nothing here names an app.

export interface ScreenSignals {
  /** Whether the app the chat runs in is in front; undefined when Varys can't tell. */
  inFront?: boolean | undefined;
  /** Whether the user faces the computer's own camera; undefined without one sending frames. */
  camera?: "facing" | "away" | undefined;
  /** Milliseconds since the keyboard or mouse was last used; undefined when Varys can't tell. */
  idleMs?: number | undefined;
}

export interface OnScreen {
  sees: boolean;
  /** Why, for the trace: "its window isn't in front". */
  why: string;
}

/** Keyboard or mouse use this recent means the user is at the screen. */
export const recentInputMs = 60_000;

/** Whether the user sees the answer, and why; undefined when Varys can't tell at all. */
export function onScreen(signals: ScreenSignals): OnScreen | undefined {
  const { inFront, camera, idleMs } = signals;
  if (inFront === false) return { sees: false, why: "its window isn't in front" };
  if (camera === "away") return { sees: false, why: "you aren't facing the screen" };
  if (camera === "facing") {
    return {
      sees: true,
      why:
        inFront === true
          ? "its window is in front and you're facing the screen"
          : "you're facing the screen",
    };
  }
  if (idleMs === undefined) return undefined;
  return idleMs <= recentInputMs
    ? { sees: true, why: "you used the keyboard or mouse just now" }
    : { sees: false, why: "the keyboard and mouse have been still for a minute" };
}
