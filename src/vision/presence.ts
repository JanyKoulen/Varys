import type { PersonEntered, PersonLeft } from "../core/events.js";

// Decides from one camera's detections when someone came in and when they left. A single frame is
// never enough: someone counts as here after a few frames in a row with a person, and as gone only
// after the room has looked empty for a while, so a person who turns away or walks behind a chair
// doesn't leave and come back.

export type PresenceEvent = PersonEntered | PersonLeft;

export interface PresenceOptions {
  /** Consecutive frames with a person before someone counts as having entered. */
  enterFrames: number;
  /** Consecutive frames without a person needed before someone can count as having left. */
  leaveFrames: number;
  /** How long the room must look empty before someone counts as having left. */
  leaveAfterMs: number;
}

interface DeviceState {
  present: boolean;
  seenStreak: number;
  emptyStreak: number;
  lastSeenAt: number;
}

export interface PresenceTracker {
  /** Records one detection result and returns an event when presence changes. */
  observe(deviceId: string, person: boolean, now: number): PresenceEvent | undefined;
  /**
   * Drops a device that went away. No event is emitted: a camera disconnecting does not mean
   * the person left, and the next frames after a reconnect start a fresh entry.
   */
  forget(deviceId: string): void;
  isPresent(deviceId: string): boolean;
}

export function createPresenceTracker(options: PresenceOptions): PresenceTracker {
  const devices = new Map<string, DeviceState>();
  const event = (type: PresenceEvent["type"], deviceId: string, now: number): PresenceEvent => ({
    type,
    deviceId,
    at: new Date(now).toISOString(),
  });

  return {
    observe(deviceId, person, now) {
      let state = devices.get(deviceId);
      if (state === undefined) {
        state = { present: false, seenStreak: 0, emptyStreak: 0, lastSeenAt: now };
        devices.set(deviceId, state);
      }
      if (person) {
        state.seenStreak += 1;
        state.emptyStreak = 0;
        state.lastSeenAt = now;
        if (!state.present && state.seenStreak >= options.enterFrames) {
          state.present = true;
          return event("person_entered", deviceId, now);
        }
        return undefined;
      }
      state.emptyStreak += 1;
      state.seenStreak = 0;
      if (
        state.present &&
        state.emptyStreak >= options.leaveFrames &&
        now - state.lastSeenAt >= options.leaveAfterMs
      ) {
        state.present = false;
        return event("person_left", deviceId, now);
      }
      return undefined;
    },

    forget(deviceId) {
      devices.delete(deviceId);
    },

    isPresent: (deviceId) => devices.get(deviceId)?.present ?? false,
  };
}
