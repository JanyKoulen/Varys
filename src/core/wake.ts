// Tells when the computer wakes from sleep. Nothing in Node says so, but a timer can: one that
// should fire every few seconds and finds far more time gone by has slept with the computer.
// Chrome and Electron's powerMonitor "resume" and many sync clients notice a wake the same way.

/** A timer this many times later than it should be slept with the computer. */
const SLEPT_FACTOR = 4;

export function watchForWake(
  onWake: (sleptMs: number) => void,
  options: { everyMs?: number; now?: () => number } = {},
): () => void {
  const everyMs = options.everyMs ?? 5000;
  const now = options.now ?? Date.now;
  let last = now();
  const timer = setInterval(() => {
    const at = now();
    const gone = at - last;
    last = at;
    if (gone >= everyMs * SLEPT_FACTOR) onWake(gone);
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
