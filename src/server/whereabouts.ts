// Where the user is, from the signs Varys has of it: the computer's keyboard and mouse in use, a
// phone in their hand, the microphone that heard them (the one that heard them best, of several).
// Each sign names the device the user is at, the computer's for any of the computer's own. It goes
// stale a few minutes after its last sign, as a desktop counts as away after some minutes still
// (Slack waits 10, Teams "a few"). Moving to another device, or coming back to one after being
// away, is an arrival: a speaker the user picked gives way to the next arrival, but not to them
// staying where they were when they picked it.

/** With no sign for this long, Varys no longer knows where the user is. */
export const whereaboutsStaleMs = 5 * 60_000;

export interface Here {
  /** The device the user is at: the computer's for any of its own. */
  deviceId: string;
  /** When the user got there. */
  since: number;
  /** When the last sign of them there came. */
  last: number;
}

export interface Whereabouts {
  /** A sign that the user was at the device at `at`. A sign older than the last one is dropped. */
  seen(deviceId: string, at: number): void;
  /** Where the user is at `at`, unless that is unknown or stale. */
  now(at: number): Here | undefined;
  /** Where the user was last seen, however long ago. */
  last(): Here | undefined;
}

export function createWhereabouts(): Whereabouts {
  let here: Here | undefined;
  return {
    seen(deviceId, at) {
      if (here !== undefined && at < here.last) return;
      const stayed =
        here !== undefined && here.deviceId === deviceId && at - here.last < whereaboutsStaleMs;
      here = { deviceId, since: stayed && here !== undefined ? here.since : at, last: at };
    },
    now(at) {
      return here !== undefined && at - here.last < whereaboutsStaleMs ? { ...here } : undefined;
    },
    last() {
      return here === undefined ? undefined : { ...here };
    },
  };
}
