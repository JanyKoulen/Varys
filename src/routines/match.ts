import { happenedIn, type VarysEvent } from "../core/events.js";
import type { Routine } from "./routine.js";

// Which routines an event runs: by its `on:` line, for speech by the phrases heard, and never again
// sooner than a routine's cooldown allows.

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Words around a request that don't change what it is: "Varys, could you…", "…, please". */
const leadIn =
  /^(?:(?:hey|hi|ok|okay|so|and|um|uh|oh|well|now|just|please|varys|can you|could you|would you|will you|let s|lets|i want to|i d like to)\s+)*/;
const tail = /(?:\s+(?:varys|please|now|thanks|thank you|for me))*$/;

/**
 * Whether a phrase was said as the request itself: at its start, after words like "Varys,
 * could you", or at its end, as in "I'm off to bed, good night". A phrase in the middle of a
 * longer request, such as "play" in "open HBO and play the latest episode", is part of something
 * else, which Claude handles.
 */
function saidPhrase(transcript: string, phrases: readonly string[]): boolean {
  const request = (text: string) => normalize(text).replace(leadIn, "").replace(tail, "");
  const said = (heard: string, wanted: string) =>
    wanted !== "" &&
    (heard === wanted || heard.startsWith(`${wanted} `) || heard.endsWith(` ${wanted}`));
  // The phrase loses the same words around it as what was heard, so "let's go" or "good night
  // Varys" still match; one that is nothing but such words, like "thanks", is taken as it is.
  return phrases.some(
    (phrase) =>
      said(request(transcript), request(phrase)) || said(normalize(transcript), normalize(phrase)),
  );
}

/**
 * The enabled routines an event should fire. For `user_said`, routines whose phrases were
 * heard win over routines that accept anything said.
 */
export function matchRoutines(event: VarysEvent, routines: readonly Routine[]): Routine[] {
  const enabled = routines.filter((routine) => routine.enabled && happenedIn(routine.place, event));
  switch (event.type) {
    case "person_entered":
    case "person_left":
      return enabled.filter(({ trigger }) => trigger.on === event.type);
    case "user_said": {
      const candidates = enabled.filter(({ trigger }) => trigger.on === "user_said");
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
        ({ trigger }) => trigger.on === "event" && trigger.event === event.name,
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
