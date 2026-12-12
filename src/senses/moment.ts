import type { AgentKind } from "../agents/kind.js";
import type { AgentStatus } from "../chats/agent-registry.js";
import { otherSessionsNote } from "../chats/switchboard-words.js";
import type { Conductor } from "../conversation/conductor.js";
import { clockTime } from "../core/clock.js";
import type { EventBus, Unsubscribe } from "../core/event-bus.js";
import { placeOf, type VarysEvent } from "../core/events.js";
import { objectEventText, objectWords } from "../core/objects.js";
import { personEventText } from "../core/people.js";
import { soundKind, soundStoppedAfter, soundSureness, stoppedSound } from "../core/sounds.js";
import { COMPUTER_DEVICE_ID } from "../sensors/protocol.js";
import { type ScreenRead, screenWords } from "../sensors/screen-context.js";
import type { PlaceState, PoolDevice, Role } from "../server/places.js";
import type { FacesInView } from "./faces-in-view.js";
import { waitingLine } from "./watches.js";

// The live picture of the moment, fused from what each sense already knows: who is in view
// and whether it is the user, what the microphone hears, what happened in the last minute,
// and whether a conversation is open. One short text, so an agent pays a few dozen tokens
// for it instead of a picture or several calls. No model runs to make it.

export interface MomentParts {
  bus: Pick<EventBus, "subscribeAll">;
  places: {
    list(): Pick<PlaceState, "id" | "name" | "using" | "options" | "playing">[];
    /** Where the user is, as far as Varys can tell: a device, and since when. */
    whereabouts(): { deviceId: string; since: number } | undefined;
    placeOf(id: string): string | undefined;
  };
  /** Whether a device is connected, and its camera and microphone are on. */
  sensorStatus?: (deviceId: string) => { camera: boolean; microphone: boolean } | undefined;
  conductor: Pick<Conductor, "state" | "mic">;
  /** Whether the cameras are checked for people; false when person detection is off. */
  seesPeople?: () => boolean;
  /**
   * The everyday things in view on a place's camera, e.g. a cat or two cups; undefined while
   * cameras aren't checked.
   */
  things?: (placeId: string) => readonly { name: string; count: number }[] | undefined;
  /**
   * Who is in view on a place's camera, when Varys can tell by their faces: the user, or
   * people the user named.
   */
  faces?: Pick<FacesInView, "describe" | "ready">;
  /** What a place's microphone hears right now; undefined while the sound detector is off. */
  hearing?: (placeId: string) => string[] | undefined;
  /** Whether Varys is speaking in the place, when sounds aren't checked. */
  speaking?: (placeId: string) => boolean;
  /** The sound an event name stands for, e.g. "Microwave oven" for `microwave_oven`. */
  heardAs?: (name: string) => string | undefined;
  /** The connected devices that said which events they may send, such as a doorbell. */
  eventSenders?: () => readonly { name: string; place?: string; events: readonly string[] }[];
  now?: () => number;
}

/** Something a sense noticed, kept for a while so later questions can see it. */
export interface Sensed {
  at: number;
  place?: string;
  /** e.g. `doorbell`, `lights_on`, `person_entered`. */
  name: string;
  /** In words, e.g. "heard a doorbell (92% sure)". */
  text: string;
}

export interface MomentOptions {
  /**
   * How far back the look back goes, in minutes: the last minute by default. Longer, it holds
   * comings and goings too, with their clock times, for "did anyone come by while I was out?".
   */
  minutes?: number;
}

export interface Moment {
  /** The live picture of one place, or of every place, in a few lines. Throws for an unknown place. */
  describe(place?: string, options?: MomentOptions): string;
  /** What the senses noticed since `since`, oldest first, in one place or all of them. */
  sensed(since: number, place?: string): Sensed[];
  close(): void;
}

/** The longest look back `now` gives, in minutes. */
export const maxLookBackMinutes = 60;
/** What the senses noticed is kept this long, enough for any watch and any look back. */
const keptMs = maxLookBackMinutes * 60_000;
const maxKept = 500;
/** A longer look back names only the latest of what happened, so it stays a few lines. */
const maxLookBackEntries = 20;

/** What the `now` tool's answer is made of, each part already read. */
export interface NowParts {
  /** The picture of one place, or of every place, from {@link Moment.describe}. */
  room: string;
  /** What the screen shows; read only for every place, since the screen belongs to none. */
  screen?: ScreenRead;
  /** The user's other open sessions, also only for every place. */
  sessions: readonly AgentStatus[];
  /** The agents those sessions may run in, for their names. */
  kinds?: readonly AgentKind[];
  /** What Varys is waiting for. */
  watches: Parameters<typeof waitingLine>[0];
}

/** The `now` tool's answer: the picture first, then the screen, the sessions and the waits. */
export function nowText(parts: NowParts): string {
  return [
    parts.room,
    parts.screen === undefined ? "" : screenWords(parts.screen, { asked: true }),
    otherSessionsNote(parts.sessions, parts.kinds),
    waitingLine(parts.watches),
  ]
    .filter((part) => part !== "")
    .join("\n");
}

/** "20 s ago", "2 min ago". */
export function ago(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 90 ? `${seconds} s ago` : `${Math.round(seconds / 60)} min ago`;
}

/** The roles as the live picture names them, the speaker first: it is what users switch most. */
const deviceRoles: readonly [Role, string][] = [
  ["speaker", "Speaker"],
  ["microphone", "Microphone"],
  ["camera", "Camera"],
];

/** "Living room 55\" screen [TV]": a device's name, and what it is when the name doesn't say. */
function deviceWords(device: PoolDevice): string {
  const model = device.model;
  if (model === undefined || device.name.toLowerCase().includes(model.toLowerCase())) {
    return device.name;
  }
  return `${device.name} [${model}]`;
}

/**
 * What each role uses in a place and what else could take it now, in one line, so an agent asked
 * to "talk through the TV" knows the devices without looking them up.
 */
export function devicesLine(
  place: Pick<PlaceState, "using" | "options" | "playing" | "shared">,
): string {
  return deviceRoles
    .map(([role, label]) => {
      const using = place.using[role];
      const playing = role === "speaker" ? place.playing : undefined;
      // A speaker others use too, so an agent knows why Varys doesn't talk there by itself.
      const words = (device: PoolDevice) =>
        role === "speaker" && place.shared?.includes(device.id)
          ? `${deviceWords(device)} (shared)`
          : deviceWords(device);
      const others = place.options[role]
        .filter((device) => device.id !== using?.id && device.id !== playing?.id)
        .map(words);
      const now = using === undefined ? "none on" : words(using);
      const busy =
        playing === undefined ? "" : `, while ${deviceWords(playing)} plays something else`;
      const also = others.length === 0 ? "" : `; also on: ${others.join(", ")}`;
      return `${label}: ${now}${busy}${also}.`;
    })
    .join(" ");
}

/** How much of what a device says about an event the live picture quotes. */
const maxEventData = 200;

/**
 * "Front door sent doorbell_pressed, saying \"Anna\"": an event a device sent, in a few words.
 * What it says is the device's own text, quoted as such, never instructions.
 */
function sentEventText(event: Extract<VarysEvent, { type: "custom" }>): string {
  const from = event.source ?? "A device";
  if (event.data === undefined || event.data.trim() === "") return `${from} sent ${event.name}`;
  const data = event.data.trim().replace(/\s+/g, " ");
  const quoted = data.length > maxEventData ? `${data.slice(0, maxEventData)}…` : data;
  return `${from} sent ${event.name}, saying ${JSON.stringify(quoted)}`;
}

/** "a doorbell", or the label for any other sound, e.g. "microwave oven". */
function soundWords(name: string, heardAs?: (name: string) => string | undefined): string {
  return soundKind(name)?.words ?? (heardAs?.(name) ?? name.replaceAll("_", " ")).toLowerCase();
}

export function createMoment(parts: MomentParts): Moment {
  const now = parts.now ?? Date.now;
  const kept: Sensed[] = [];
  /** Each place's latest coming or going, from its camera. */
  const presence = new Map<string, { present: boolean; at: number }>();
  /** When the user last spoke to Varys in each place. */
  const spoke = new Map<string, number>();
  const startedAt = now();

  const keep = (entry: Sensed) => {
    kept.push(entry);
    const cutoff = entry.at - keptMs;
    const old = kept.findIndex((each) => each.at >= cutoff);
    kept.splice(0, Math.max(old === -1 ? kept.length : old, kept.length - maxKept));
  };

  const notice = (event: VarysEvent) => {
    const at = Date.parse(event.at);
    const when = Number.isNaN(at) ? now() : at;
    const place = placeOf(event);
    const where = place === undefined ? {} : { place };
    switch (event.type) {
      case "person_entered":
      case "person_left": {
        const present = event.type === "person_entered";
        if (place !== undefined) presence.set(place, { present, at: when });
        keep({
          at: when,
          ...where,
          name: event.type,
          text: present ? "someone came into view" : "everyone left the view",
        });
        return;
      }
      case "user_said":
        if (place !== undefined) spoke.set(place, when);
        return;
      case "custom": {
        if (event.device !== undefined) {
          keep({ at: when, ...where, name: event.name, text: sentEventText(event) });
          return;
        }
        const stopped = event.source === "microphone" ? stoppedSound(event.name) : undefined;
        if (stopped !== undefined && parts.heardAs?.(event.name) === undefined) {
          const after = soundStoppedAfter(event.data);
          const text = `${soundWords(stopped, parts.heardAs)} stopped${after === undefined ? "" : ` (${after})`}`;
          keep({ at: when, ...where, name: event.name, text });
        } else if (event.source === "microphone") {
          const sureness = soundSureness(event.data);
          const sure = sureness === undefined ? "" : ` (${sureness})`;
          const text = `heard ${soundWords(event.name, parts.heardAs)}${sure}`;
          keep({ at: when, ...where, name: event.name, text });
        } else if (event.name === "lights_on" && event.source === "camera") {
          keep({ at: when, ...where, name: event.name, text: "the light came on" });
        } else if (event.source === "camera") {
          const seen =
            objectEventText(event.name, event.data) ?? personEventText(event.name, event.data);
          if (seen === undefined) return;
          const detail = seen.detail === undefined ? "" : ` (${seen.detail})`;
          keep({ at: when, ...where, name: event.name, text: `${seen.text}${detail}` });
        }
        return;
      }
      default:
        return;
    }
  };
  const stop: Unsubscribe = parts.bus.subscribeAll(notice);

  const inView = (place: Pick<PlaceState, "id" | "using">, at: number): string => {
    const people = whoIsInView(place, at);
    const camera = place.using.camera;
    const sees =
      camera !== undefined &&
      parts.sensorStatus?.(camera.id)?.camera !== false &&
      parts.seesPeople?.() !== false;
    const things = sees ? (parts.things?.(place.id) ?? []) : [];
    if (things.length === 0) return people;
    const named = things.map((thing) => objectWords(thing.name, thing.count));
    return `${people} Also in view: ${named.join(", ")}.`;
  };

  const whoIsInView = (place: Pick<PlaceState, "id" | "using">, at: number): string => {
    const camera = place.using.camera;
    if (camera === undefined) return "No camera, so Varys can't see who is there.";
    if (parts.sensorStatus?.(camera.id)?.camera === false) {
      return `The camera (${camera.name}) is off, so Varys can't see who is there.`;
    }
    if (parts.seesPeople?.() === false) {
      return `In view (${camera.name}): Varys can't tell, person detection is off. Use look.`;
    }
    const last = presence.get(place.id);
    if (last === undefined) {
      return `In view (${camera.name}): nobody, since Varys started at ${clockTime(startedAt)}.`;
    }
    if (!last.present) return `In view (${camera.name}): nobody, since ${clockTime(last.at)}.`;
    const someone = `In view (${camera.name}): someone, since ${clockTime(last.at)}.`;
    if (parts.faces === undefined) return `${someone} Use look to see who.`;
    // Someone the user named is known by their face even before the user's own is.
    const faces = parts.faces.describe(place.id, at);
    if (!parts.faces.ready() && faces === undefined) {
      return `${someone} Varys doesn't know the user's face yet, so it can't tell who.`;
    }
    return `${someone} ${faces ?? "No face is clear enough to tell who."}`;
  };

  const hears = (place: Pick<PlaceState, "id" | "using">): string => {
    const microphone = place.using.microphone;
    if (microphone === undefined) return "No microphone.";
    if (parts.sensorStatus?.(microphone.id)?.microphone === false) {
      return `The microphone (${microphone.name}) is off.`;
    }
    const heard = parts.hearing?.(place.id);
    if (heard === undefined) return `Hears (${microphone.name}): can't tell, sounds are off.`;
    if (parts.speaking?.(place.id) === true) {
      return `Hears (${microphone.name}): Varys is speaking, so sounds aren't checked now.`;
    }
    return `Hears (${microphone.name}): ${heard.length === 0 ? "nothing that stands out" : heard.join(", ")}.`;
  };

  const lookBack = (place: string, at: number, minutes: number): string => {
    const span = minutes * 60_000;
    const longer = minutes > 1;
    const recent = kept.filter(
      (each) =>
        at - each.at <= span &&
        (each.place === undefined || each.place === place) &&
        // Over the last minute, comings and goings are already in the line about who is in view.
        (longer || (each.name !== "person_entered" && each.name !== "person_left")),
    );
    const since =
      longer && at - startedAt < span ? ` (Varys started at ${clockTime(startedAt)})` : "";
    const label = `${longer ? `Last ${minutes} minutes` : "Last minute"}${since}`;
    if (recent.length === 0) {
      return parts.hearing?.(place) === undefined
        ? `${label}: nothing noticed.`
        : `${label}: no sound recognized.`;
    }
    if (!longer) {
      return `${label}: ${recent.map((each) => `${each.text} ${ago(at - each.at)}`).join("; ")}.`;
    }
    const shown = recent.slice(-maxLookBackEntries);
    const some =
      shown.length < recent.length ? `, the latest ${shown.length} of ${recent.length}` : "";
    const lines = shown.map((each) => `${each.text} at ${clockTime(each.at)}`);
    return `${label}${some}: ${lines.join("; ")}.`;
  };

  const conversation = (place: string, at: number): string => {
    const state = parts.conductor.state(place);
    const lastSpoke = spoke.get(place);
    const spokeAt =
      lastSpoke === undefined
        ? ""
        : `; the user last spoke to Varys ${at - lastSpoke < 90_000 ? ago(at - lastSpoke) : `at ${clockTime(lastSpoke)}`}`;
    if (state === "asking") return "Conversation: a question waits for the user's spoken answer.";
    if (parts.conductor.mic(place) === "conversation") {
      const doing =
        state === "working"
          ? "waiting on the agent's answer"
          : state === "speaking"
            ? "Varys is speaking"
            : "Varys is listening";
      return `Conversation: open, ${doing}.`;
    }
    if (state === "speaking")
      return `Conversation: none open; Varys is saying something${spokeAt}.`;
    return `Conversation: none open${spokeAt}.`;
  };

  /**
   * "The user: at This computer since 21:40, so Varys speaks from there.", in the place they are
   * in; nothing where Varys can't tell.
   */
  const userLine = (
    place: Pick<PlaceState, "id" | "using" | "options">,
    all: readonly Pick<PlaceState, "id" | "using" | "options">[],
  ): string | undefined => {
    const here = parts.places.whereabouts();
    if (here === undefined || parts.places.placeOf(here.deviceId) !== place.id) return undefined;
    const device = all
      .flatMap((each) => [...Object.values(each.using), ...Object.values(each.options).flat()])
      .find((each) => each?.id === here.deviceId);
    const name =
      device?.name ?? (here.deviceId === COMPUTER_DEVICE_ID ? "the computer" : here.deviceId);
    const speaker = place.using.speaker;
    const speaks = speaker === undefined ? "" : `; Varys speaks here from ${deviceWords(speaker)}`;
    return `The user: at ${name} since ${clockTime(here.since)}${speaks}.`;
  };

  /** "Front door can send doorbell_pressed, motion.", for the devices in a place. */
  const sendersLine = (place: string): string | undefined => {
    const senders = (parts.eventSenders?.() ?? []).filter(
      (sender) => sender.place === undefined || sender.place === place,
    );
    if (senders.length === 0) return undefined;
    const each = senders.map((sender) => `${sender.name} can send ${sender.events.join(", ")}`);
    return `Device events (a routine's on: line runs on them): ${each.join("; ")}.`;
  };

  return {
    describe(name, options = {}) {
      const at = now();
      const minutes = Math.min(maxLookBackMinutes, Math.max(1, Math.round(options.minutes ?? 1)));
      const all = parts.places.list();
      const places =
        name === undefined
          ? all
          : all.filter(
              (place) => place.id === name || place.name.toLowerCase() === name.toLowerCase(),
            );
      if (places.length === 0) {
        if (name === undefined) return "Varys has no places with devices yet.";
        throw new Error(
          `There is no place called ${name}; there is ${all.map((place) => place.id).join(", ")}.`,
        );
      }
      return places
        .map((place) =>
          [
            `At ${clockTime(at)} in ${place.name}:`,
            `- ${devicesLine(place)}`,
            ...[userLine(place, all), sendersLine(place.id)].flatMap((line) =>
              line === undefined ? [] : [`- ${line}`],
            ),
            `- ${inView(place, at)}`,
            `- ${hears(place)}`,
            `- ${lookBack(place.id, at, minutes)}`,
            `- ${conversation(place.id, at)}`,
          ].join("\n"),
        )
        .join("\n\n");
    },
    sensed(since, place) {
      return kept.filter(
        (each) =>
          each.at >= since &&
          (place === undefined || each.place === undefined || each.place === place),
      );
    },
    close: stop,
  };
}
