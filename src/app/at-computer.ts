import { COMPUTER_DEVICE_ID } from "../sensors/protocol.js";

// The computer's keyboard and mouse say when the user is at it: each use is a sign for the
// places (see server/whereabouts.ts), so Varys speaks from the computer while the user works
// there and from the place's own speaker once they have left it. Varys looks every few seconds,
// and stops where the computer can't tell (only macOS answers for now); a look that fails once
// it has answered, e.g. while the computer is busy, is skipped.

/** How often Varys looks at when the keyboard and mouse were last used. */
const everyMs = 5000;

export interface AtComputerParts {
  /** How long since the keyboard or mouse was last used; undefined where Varys can't tell. */
  idleMs: () => Promise<number | undefined>;
  userAt: (deviceId: string, at: number) => void;
  /**
   * Whether an agent of Varys's own is at work, perhaps on the keyboard and mouse itself: their
   * use then isn't a sign of the user.
   */
  working: () => boolean;
  /** Whether input at that time may have been Varys's own hands on the screen. */
  ownUse?: (at: number) => boolean;
  now?: () => number;
  everyMs?: number;
}

/** Looks at the keyboard and mouse until the returned function is called. */
export function watchComputerUse(parts: AtComputerParts): () => void {
  const now = parts.now ?? Date.now;
  let stopped = false;
  let lastUse: number | undefined;
  /** Looks with no answer before any answer came. */
  let unanswered = 0;
  const look = async () => {
    const idle = await parts.idleMs().catch(() => undefined);
    if (stopped) return;
    if (idle === undefined) {
      unanswered += 1;
      if (lastUse === undefined && unanswered >= 3) stop();
      return;
    }
    const used = now() - idle;
    // The same use seen again says nothing new.
    if (lastUse !== undefined && Math.abs(used - lastUse) < 1000) return;
    lastUse = used;
    if (!parts.working() && parts.ownUse?.(used) !== true) parts.userAt(COMPUTER_DEVICE_ID, used);
  };
  const timer = setInterval(() => void look(), parts.everyMs ?? everyMs);
  timer.unref?.();
  void look();
  function stop(): void {
    stopped = true;
    clearInterval(timer);
  }
  return stop;
}
