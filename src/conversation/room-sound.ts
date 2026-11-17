import type { Hearing } from "../voice/hearing.js";

// Music on a speaker can drown out the user, so that Varys hears neither their voice nor their
// words. A smart speaker turns its music down the moment it may be spoken to, and back up once
// the user is done. Varys does the same with what plays on the room's speaker for someone else:
// when it hears "Hey Varys", or a voice over the music that may be the user's. Turned down, the
// music no longer drowns them out, so Varys can tell their voice and hear their words. When
// that keeps turning out to be nothing for Varys, such as the user singing along, it waits
// longer each time before it turns the music down by voice again; "Hey Varys" always does.

/** It stays down until the user's voice hasn't been heard for this long. */
const holdMs = 5000;
/** After a time that came to nothing for Varys, a voice doesn't turn it down for this long... */
const firstWaitMs = 60_000;
/** ...doubling each time, up to this. */
const maxWaitMs = 15 * 60_000;
/** It goes back up by now at the latest, whatever the user does. */
const maxDownMs = 60_000;

export interface RoomSoundParts {
  /** Turns down what the device's speaker plays for someone else, or back up. */
  quieter: (deviceId: string, on: boolean) => void;
  now: () => number;
}

export interface RoomSound {
  /**
   * The user may be talking to Varys on the device: "Hey Varys" (`sure`), or a voice over the
   * music that may be theirs.
   */
  mayTalk(deviceId: string, sure: boolean): void;
  /** A conversation opened on the device: turning the music down was right. */
  opened(deviceId: string): void;
  /** The microphone heard more on the device: back up once the user is done. */
  heard(deviceId: string, hearing: Hearing): void;
  /** The device went away: back up now. */
  forget(deviceId: string): void;
}

interface Down {
  since: number;
  /** A conversation opened while it was down. */
  opened: boolean;
}

export function createRoomSound(parts: RoomSoundParts): RoomSound {
  const { now } = parts;
  const down = new Map<string, Down>();
  /** Per device, how long a voice waits after a time that came to nothing, and until when. */
  const waits = new Map<string, { ms: number; until: number }>();

  const up = (deviceId: string) => {
    const was = down.get(deviceId);
    if (was === undefined) return;
    down.delete(deviceId);
    parts.quieter(deviceId, false);
    if (was.opened) {
      waits.delete(deviceId);
      return;
    }
    const ms = Math.min((waits.get(deviceId)?.ms ?? firstWaitMs / 2) * 2, maxWaitMs);
    waits.set(deviceId, { ms, until: now() + ms });
  };

  return {
    mayTalk(deviceId, sure) {
      if (down.has(deviceId)) return;
      if (!sure && now() < (waits.get(deviceId)?.until ?? 0)) return;
      down.set(deviceId, { since: now(), opened: false });
      parts.quieter(deviceId, true);
    },
    opened(deviceId) {
      const was = down.get(deviceId);
      if (was !== undefined) was.opened = true;
    },
    heard(deviceId, hearing) {
      const was = down.get(deviceId);
      if (was === undefined) return;
      const at = now();
      const last = Math.max(was.since, hearing.lastUserAt() ?? 0);
      if (at - last >= holdMs || at - was.since >= maxDownMs) up(deviceId);
    },
    forget(deviceId) {
      up(deviceId);
      waits.delete(deviceId);
    },
  };
}
