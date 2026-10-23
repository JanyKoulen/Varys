import type { Unsubscribe } from "../core/event-bus.js";
import type { AudioSource } from "../core/providers.js";
import type { Routine, Trigger } from "../routines/routine.js";
import { nextFireTime } from "../routines/schedule.js";
import type { Places } from "../server/places.js";
import { type App, taskIdPrefix } from "./app.js";
import type { Conductor, VoiceState as DeviceState } from "./conductor.js";
import type { ViewState, VoiceState } from "./control-protocol.js";

export interface ViewSourceParts {
  /** Undefined until the app has started. */
  app: () => App | undefined;
  places: Pick<Places, "list">;
  /** Hears a place's microphone by its id. */
  microphones: AudioSource;
  conductor: Pick<Conductor, "state">;
  /** The latest log lines, as the console's timeline has them. */
  log?: () => { at: string; text: string }[];
  now?: () => number;
}

/** What the terminal view shows, built from what Varys already knows, with no model call. */
export interface ViewSource {
  snapshot(): ViewState;
  close(): void;
}

/** Sessions and tasks the view lists: those active in the last 5 hours. */
export const viewWindowMs = 5 * 3_600_000;
const levelEveryMs = 100;
const levelCount = 12;
const maxLog = 40;

const voiceWords: Record<DeviceState, VoiceState> = {
  idle: "ready",
  talking: "listening",
  working: "working",
  asking: "asking",
  speaking: "speaking",
};

function quoted(phrases: readonly string[]): string {
  return phrases.map((phrase) => `"${phrase}"`).join(" or ");
}

/** When a routine runs, in words, e.g. "when you come in" or "every day at 23:00". */
export function describeTrigger(trigger: Trigger): string {
  switch (trigger.on) {
    case "person_entered":
      return "when you come in";
    case "person_left":
      return "when you leave";
    case "user_said":
      return trigger.phrases === undefined
        ? "when you ask for it"
        : `when you say ${quoted(trigger.phrases)}`;
    case "agent_notification":
      return trigger.sources === undefined
        ? "when an agent reports"
        : `when ${trigger.sources.join(" or ")} reports`;
    case "event":
      return `on ${trigger.event}`;
    case "schedule": {
      const schedule = trigger.schedule;
      if ("every" in schedule) {
        const minutes = Math.round(schedule.every / 60_000);
        return minutes % 60 === 0 ? `every ${minutes / 60}h` : `every ${minutes}m`;
      }
      const days = schedule.days === undefined ? "every day" : schedule.days.join(", ");
      return `${days} at ${schedule.at.join(", ")}`;
    }
  }
}

/** Microphone loudness from 0 to 1, on a decibel scale so quiet speech still shows. */
export function audioLevel(audio: Int16Array): number {
  if (audio.length === 0) return 0;
  let sum = 0;
  for (const sample of audio) sum += sample * sample;
  const rms = Math.sqrt(sum / audio.length) / 32768;
  if (rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.min(1, Math.max(0, (db + 60) / 50));
}

export function createViewSource(parts: ViewSourceParts): ViewSource {
  const now = parts.now ?? Date.now;
  const levels: number[] = Array.from({ length: levelCount }, () => 0);
  let peak = 0;
  let heard: { place: string; stop: Unsubscribe } | undefined;

  const place = () => parts.places.list()[0];

  /** Follows the microphone of the place the view shows, which can change with `varys use`. */
  const follow = (id: string | undefined) => {
    if (heard?.place === id) return;
    heard?.stop();
    heard = undefined;
    if (id === undefined) return;
    heard = {
      place: id,
      stop: parts.microphones.onAudio(id, (audio) => {
        peak = Math.max(peak, audioLevel(audio));
      }),
    };
  };

  const timer = setInterval(() => {
    follow(place()?.id);
    levels.push(peak);
    levels.splice(0, levels.length - levelCount);
    peak = 0;
  }, levelEveryMs);
  timer.unref?.();

  const routineRow = (routine: Routine, app: App, at: number) => {
    const last = app.shelf
      .entries()
      .filter(
        (entry) =>
          entry.kind === "task" &&
          entry.title === routine.name &&
          !entry.id.startsWith(taskIdPrefix),
      )
      .at(-1);
    const trigger = routine.trigger;
    let nextRun: number | undefined;
    if (trigger.on === "schedule" && routine.enabled) {
      try {
        nextRun = nextFireTime(trigger.schedule, new Date(at)).getTime();
      } catch {
        nextRun = undefined;
      }
    }
    return {
      name: routine.name,
      when: describeTrigger(trigger),
      enabled: routine.enabled,
      ...(last === undefined
        ? {}
        : {
            lastRun: {
              at: last.at,
              ...(last.state === undefined ? {} : { state: last.state }),
            },
          }),
      ...(nextRun === undefined ? {} : { nextRun }),
    };
  };

  return {
    snapshot() {
      const at = now();
      const current = place();
      const app = parts.app();
      const microphone = current?.using.microphone;
      const voice: VoiceState =
        current === undefined || microphone === undefined
          ? "no mic"
          : voiceWords[parts.conductor.state(current.id)];
      const devices = {
        ...(microphone === undefined ? {} : { microphone: microphone.name }),
        ...(current?.using.camera === undefined ? {} : { camera: current.using.camera.name }),
        ...(current?.using.speaker === undefined ? {} : { speaker: current.using.speaker.name }),
      };
      const sessions =
        app?.agents.active(viewWindowMs).map((agent) => ({
          name: agent.name,
          lastActive: agent.lastActive,
          ...(agent.folder === undefined ? {} : { folder: agent.folder }),
          ...(agent.state === undefined ? {} : { state: agent.state }),
          ...(agent.note === undefined ? {} : { note: agent.note }),
          ...(agent.harness === undefined ? {} : { harness: agent.harness }),
        })) ?? [];
      const tasks =
        app?.shelf
          .entries()
          .filter(
            (entry) =>
              entry.kind === "task" &&
              entry.id.startsWith(taskIdPrefix) &&
              at - entry.at <= viewWindowMs,
          )
          .reverse()
          .map((entry) => ({
            title: entry.title,
            since: entry.since,
            at: entry.at,
            ...(entry.folder === undefined ? {} : { folder: entry.folder }),
            ...(entry.state === undefined ? {} : { state: entry.state }),
            ...(entry.note === undefined ? {} : { note: entry.note }),
          })) ?? [];
      return {
        place: { id: current?.id ?? "", name: current?.name ?? "" },
        voice,
        levels: voice === "no mic" ? levels.map(() => 0) : [...levels],
        devices,
        sessions,
        tasks,
        routines: app?.routines().map((routine) => routineRow(routine, app, at)) ?? [],
        conversation: app?.conversation.lines() ?? [],
        log: (parts.log?.() ?? []).slice(-maxLog),
      };
    },

    close() {
      clearInterval(timer);
      follow(undefined);
    },
  };
}
