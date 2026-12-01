import { matchDevice, type PlaceState, type Role, roles } from "../server/places.js";

// A device the user picked for a place, such as the kitchen speaker, that Varys can't reach is
// said out loud once, right after a conversation, instead of Varys quietly talking elsewhere:
// "By the way, I can't reach the Kitchen speaker, so I'm talking from here for now. Is it
// switched on?" Home Assistant does the like: a device that goes away is marked unavailable and
// logged once, and once again when it is back, rather than failing in silence.

/** A picked device missing for less than this is coming back by itself, e.g. after a restart. */
const MISSING_MS = 2 * 60_000;
/** One device is told about at most once in this long, so a phone that comes and goes isn't. */
const TELL_AGAIN_MS = 12 * 60 * 60_000;

export interface MissingDevicesParts {
  places: { list(): readonly PlaceState[] };
  say: (text: string, deviceId: string) => Promise<void>;
  log: (line: string) => void;
  now?: () => number;
}

export interface MissingDevices {
  /** Notes which picked devices can't be reached now; call it every half minute or so. */
  look(): void;
  /**
   * A conversation on the device ended: says that a picked device can't be reached, if one has
   * been gone a while and wasn't told about yet. Resolves whether it said something.
   */
  afterConversation(deviceId: string): Promise<boolean>;
}

/** A picked device that is gone, by place and role. */
interface Gone {
  place: string;
  role: Role;
  ref: string;
  name: string;
  since: number;
  told: boolean;
}

/** What Varys can't do without it, and what it does instead. */
function sentence(name: string, role: Role, places: number): string {
  const here = places > 1 ? "" : " from here";
  const what =
    role === "speaker"
      ? `I can't reach ${name}, so I'm talking${here} for now.`
      : role === "camera"
        ? `I can't see through ${name} right now.`
        : `I can't hear through ${name}, so I'm listening${here} for now.`;
  return `By the way, ${what} Is it switched on?`;
}

/** How a pick is said: its name, or "the speaker you picked" for a device id such as cast-0f1e…. */
function spoken(ref: string, role: Role): string {
  return /^[a-z]+-[a-z0-9-]*[0-9a-f]{8}/.test(ref) && !ref.includes(" ")
    ? `the ${role} you picked`
    : ref;
}

export function createMissingDevices(parts: MissingDevicesParts): MissingDevices {
  const now = parts.now ?? Date.now;
  /** The picked devices gone now, by place, role and pick. */
  const gone = new Map<string, Gone>();
  /** When each device was last told about, by its pick. */
  const toldAt = new Map<string, number>();
  /** The names devices had when they were last seen, so one gone is still called by it. */
  const names = new Map<string, string>();

  const look = () => {
    const at = now();
    const places = parts.places.list();
    const still = new Set<string>();
    for (const place of places) {
      for (const role of roles) {
        for (const device of place.options[role]) names.set(device.id, device.name);
        const ref = place.chosen[role];
        if (ref === undefined) continue;
        // Reachable when a device that can take the role now is the one picked, busy or not.
        if (matchDevice(ref, place.options[role], role).length > 0) continue;
        const key = `${place.id}\n${role}\n${ref}`;
        still.add(key);
        if (gone.has(key)) continue;
        gone.set(key, {
          place: place.id,
          role,
          ref,
          name: names.get(ref) ?? spoken(ref, role),
          since: at,
          told: false,
        });
      }
    }
    for (const [key, entry] of gone) {
      if (still.has(key)) continue;
      gone.delete(key);
      if (entry.told) parts.log(`${entry.name} is back`);
    }
  };

  return {
    look,
    async afterConversation(deviceId) {
      look();
      const at = now();
      const places = parts.places.list();
      // The place the conversation was in, else any: a speaker gone is heard of wherever.
      const here = places.find(
        (place) =>
          place.id === deviceId ||
          Object.values(place.using).some((device) => device?.id === deviceId),
      );
      const due = [...gone.values()].find(
        (entry) =>
          !entry.told &&
          at - entry.since >= MISSING_MS &&
          (here === undefined || entry.place === here.id) &&
          at - (toldAt.get(entry.ref) ?? Number.NEGATIVE_INFINITY) >= TELL_AGAIN_MS,
      );
      if (due === undefined) return false;
      due.told = true;
      toldAt.set(due.ref, at);
      parts.log(`telling the user ${due.name} can't be reached`);
      await parts.say(sentence(due.name, due.role, places.length), deviceId);
      return true;
    },
  };
}
