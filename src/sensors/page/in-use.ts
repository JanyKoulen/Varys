// A touch on the page, or a key pressed on it, says the phone is in use: Varys counts the user as
// being at it and speaks from it. Told at most every few seconds: a sign every few minutes keeps
// them there, and Varys itself hears any device say it at most every two seconds (hub.ts).

const everyMs = 5000;

/** Calls `tell` when the user touches `target`, until the returned function is called. */
export function tellWhenInUse(
  target: Pick<EventTarget, "addEventListener" | "removeEventListener">,
  tell: () => void,
  now: () => number = Date.now,
): () => void {
  let last = Number.NEGATIVE_INFINITY;
  const touched = () => {
    const at = now();
    if (at - last < everyMs) return;
    last = at;
    tell();
  };
  for (const type of ["pointerdown", "keydown"]) {
    target.addEventListener(type, touched, { passive: true });
  }
  return () => {
    for (const type of ["pointerdown", "keydown"]) target.removeEventListener(type, touched);
  };
}
