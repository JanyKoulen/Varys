// Where the user is, from the signs Varys has of it: the computer's keyboard and mouse in use, a
// phone in their hand, the microphone that heard them (the one that heard them best, of several).
// Each sign names the spot the user is at, a device or the computer as a whole. A spot goes stale
// a few minutes after its last sign, as a desktop counts as away after some minutes still (Slack
// waits 10, Teams "a few"). Moving to another spot, or coming back to one after being away, is an
// arrival: a speaker the user picked gives way to the next arrival, but not to them staying where
// they were when they picked it.

/** A spot with no sign for this long no longer says where the user is. */
export const staleMs = 5 * 60_000;

export interface Spot {
  /** The spot: a device's id, or the computer's for any of its own. */
  spot: string;
  /** When the user got there. */
  since: number;
  /** When the last sign of them there came. */
  last: number;
}

export interface Whereabouts {
  /** A sign that the user was at the spot at `at`. A sign older than the last one is dropped. */
  seen(spot: string, at: number): void;
  /** Where the user is at `at`, unless that is unknown or stale. */
  now(at: number): Spot | undefined;
  /** Where the user was last seen, however long ago. */
  last(): Spot | undefined;
}

export function createWhereabouts(): Whereabouts {
  let here: Spot | undefined;
  return {
    seen(spot, at) {
      if (here !== undefined && at < here.last) return;
      const stayed = here !== undefined && here.spot === spot && at - here.last < staleMs;
      here = { spot, since: stayed && here !== undefined ? here.since : at, last: at };
    },
    now(at) {
      return here !== undefined && at - here.last < staleMs ? { ...here } : undefined;
    },
    last() {
      return here === undefined ? undefined : { ...here };
    },
  };
}
