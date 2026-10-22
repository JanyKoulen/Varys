import type { VarysEvent } from "../core/events.js";
import type { Routine } from "./routine.js";

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function saidPhrase(transcript: string, phrases: readonly string[]): boolean {
  const heard = ` ${normalize(transcript)} `;
  return phrases.some((phrase) => {
    const wanted = normalize(phrase);
    return wanted !== "" && heard.includes(` ${wanted} `);
  });
}

function fromDevice(devices: readonly string[] | undefined, deviceId: string): boolean {
  return devices === undefined || devices.includes(deviceId);
}

/**
 * The enabled routines an event should fire. For `user_said`, routines whose phrases were
 * heard win over routines that accept anything said.
 */
export function matchRoutines(event: VarysEvent, routines: readonly Routine[]): Routine[] {
  const enabled = routines.filter((routine) => routine.enabled);
  switch (event.type) {
    case "person_entered":
    case "person_left":
      return enabled.filter(
        ({ trigger }) => trigger.on === event.type && fromDevice(trigger.devices, event.deviceId),
      );
    case "user_said": {
      const candidates = enabled.filter(
        ({ trigger }) => trigger.on === "user_said" && fromDevice(trigger.devices, event.deviceId),
      );
      const byPhrase = candidates.filter(
        ({ trigger }) =>
          trigger.on === "user_said" &&
          trigger.phrases !== undefined &&
          saidPhrase(event.transcript, trigger.phrases),
      );
      if (byPhrase.length > 0) {
        return byPhrase;
      }
      return candidates.filter(
        ({ trigger }) => trigger.on === "user_said" && trigger.phrases === undefined,
      );
    }
    case "agent_notification":
      return enabled.filter(
        ({ trigger }) =>
          trigger.on === "agent_notification" &&
          (trigger.sources === undefined || trigger.sources.includes(event.source)),
      );
    case "schedule_tick":
      return enabled.filter(
        (routine) => routine.trigger.on === "schedule" && routine.name === event.routine,
      );
    case "custom":
      return enabled.filter(
        ({ trigger }) =>
          trigger.on === "event" &&
          trigger.event === event.name &&
          (trigger.devices === undefined ||
            (event.deviceId !== undefined && trigger.devices.includes(event.deviceId))),
      );
  }
}

/** Remembers when each routine last started, so a routine can't fire again too soon. */
export function createCooldowns(now: () => number = Date.now) {
  const lastStarted = new Map<string, number>();
  return {
    /** Records a start and returns true, or returns false while the routine is cooling down. */
    tryStart(routine: Routine): boolean {
      const time = now();
      const last = lastStarted.get(routine.name);
      if (last !== undefined && time - last < routine.cooldownMs) {
        return false;
      }
      lastStarted.set(routine.name, time);
      return true;
    },
    /** Whether the routine could start now, without recording a start. */
    ready(routine: Routine): boolean {
      const last = lastStarted.get(routine.name);
      return last === undefined || now() - last >= routine.cooldownMs;
    },
  };
}
