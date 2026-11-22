import { objectEventWords } from "../core/objects.js";
import { soundKind } from "../core/sounds.js";
import { listed } from "../core/words.js";
import type { Trigger } from "./routine.js";

const either = (words: readonly string[]) => listed(words, "or");

function every(ms: number): string {
  // A schedule runs at most once a minute, but `every: 90s` is still not whole minutes.
  if (ms % 60_000 !== 0) return `every ${Math.round(ms / 1000)} seconds`;
  const minutes = ms / 60_000;
  if (minutes % 1440 === 0) return minutes === 1440 ? "every day" : `every ${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? "every hour" : `every ${minutes / 60} hours`;
  return minutes === 1 ? "every minute" : `every ${minutes} minutes`;
}

/**
 * When a routine runs, in plain words, e.g. "when someone comes in" or "at 08:30 on mon, fri":
 * what Varys notes when one runs, so "why did you say that?" can be answered.
 */
export function runsWhen(trigger: Trigger): string {
  switch (trigger.on) {
    case "person_entered":
      return "when someone comes in";
    case "person_left":
      return "when the room empties";
    case "user_said":
      return trigger.phrases === undefined
        ? "when the user says something"
        : `when the user says ${either(trigger.phrases.map((phrase) => `"${phrase}"`))}`;
    case "agent_notification":
      return trigger.sources === undefined
        ? "when a coding agent sends a notification"
        : `when ${either(trigger.sources)} sends a notification`;
    case "event": {
      if (trigger.event === "lights_on") return "when the light goes on";
      const sound = soundKind(trigger.event);
      if (sound !== undefined) return `when Varys hears ${sound.words}`;
      const sees = objectEventWords(trigger.event);
      if (sees !== undefined) return `when Varys sees ${sees}`;
      return `when ${trigger.event} happens`;
    }
    case "schedule": {
      const schedule = trigger.schedule;
      if ("every" in schedule) return every(schedule.every);
      const days = schedule.days === undefined ? "every day" : `on ${either(schedule.days)}`;
      return `at ${either(schedule.at)} ${days}`;
    }
  }
}
