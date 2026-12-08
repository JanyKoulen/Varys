import * as z from "zod/mini";

// The events that move through Varys: someone came or went, the user said something, an agent sent
// a notification, a schedule fired, or a custom event: a sound such as `doorbell`, a light going
// on, a thing coming into view, or one an agent sends with `varys emit`. Routines run on them
// (`on:` in a routine file) and agents read them back as recent events. Each one is checked
// against these schemas as it is published, because much of what fills them comes from a
// microphone, a camera or another program.

const timestamp = z.iso.datetime({ offset: true });
const deviceId = z.string().check(z.minLength(1), z.maxLength(128));

const personEnteredSchema = z.object({
  type: z.literal("person_entered"),
  deviceId,
  at: timestamp,
});

const personLeftSchema = z.object({
  type: z.literal("person_left"),
  deviceId,
  at: timestamp,
});

/** `transcript` is whatever the microphone heard. Treat it as untrusted input. */
const userSaidSchema = z.object({
  type: z.literal("user_said"),
  deviceId,
  at: timestamp,
  transcript: z.string().check(z.maxLength(2000)),
});

const agentNotificationSchema = z.object({
  type: z.literal("agent_notification"),
  source: z.string().check(z.minLength(1), z.maxLength(64)),
  message: z.string().check(z.maxLength(4000)),
  at: timestamp,
});

const scheduleTickSchema = z.object({
  type: z.literal("schedule_tick"),
  routine: z.string().check(z.minLength(1), z.maxLength(128)),
  at: timestamp,
  /** When it was due, set only when it fires late, e.g. because the computer was asleep. */
  due: z.optional(timestamp),
});

/** Lowercase letters, digits, `_` and `-`, e.g. `lights_on` or `build-failed`. */
export const customEventNamePattern = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * An event an agent, a script or Varys itself names, e.g. `varys emit build_failed`. Routines
 * pick it up with `on: build_failed`. `data` is whoever emitted it's text: treat it as untrusted.
 */
const customEventSchema = z.object({
  type: z.literal("custom"),
  name: z.string().check(z.regex(customEventNamePattern, "use lowercase letters, digits, _ or -")),
  /** Who emitted it, e.g. "camera" or "my-app". */
  source: z.optional(z.string().check(z.minLength(1), z.maxLength(80))),
  data: z.optional(z.string().check(z.maxLength(2000))),
  /** The place it happened in, if any, so a routine can attach its frame or speak there. */
  deviceId: z.optional(deviceId),
  /**
   * The device that sent it, when one did, such as a doorbell that says it was pressed: a
   * routine's picture comes from its camera, since it may have sent one with the event.
   */
  device: z.optional(deviceId),
  at: timestamp,
});

export const eventSchema = z.discriminatedUnion("type", [
  personEnteredSchema,
  personLeftSchema,
  userSaidSchema,
  agentNotificationSchema,
  scheduleTickSchema,
  customEventSchema,
]);

export type VarysEvent = z.infer<typeof eventSchema>;
export type EventType = VarysEvent["type"];
export type EventOf<T extends EventType> = Extract<VarysEvent, { type: T }>;

export type PersonEntered = EventOf<"person_entered">;
export type PersonLeft = EventOf<"person_left">;
export type UserSaid = EventOf<"user_said">;
export type ScheduleTick = EventOf<"schedule_tick">;
export type CustomEvent = EventOf<"custom">;

/** Names a custom event can't take, because Varys's own events or routine triggers use them. */
export const reservedEventNames: readonly string[] = [
  "person_entered",
  "person_left",
  "user_said",
  "agent_notification",
  "schedule",
  "schedule_tick",
  "custom",
];

/** Why a name can't be a custom event, or undefined if it can. */
export function customEventNameProblem(name: string): string | undefined {
  if (!customEventNamePattern.test(name)) {
    return "event names use lowercase letters, digits, _ or -, starting with a letter";
  }
  if (reservedEventNames.includes(name)) {
    return `"${name}" is one of Varys's own events`;
  }
  return undefined;
}

/**
 * Where an event happened. Varys's senses publish the place's id as `deviceId`; events from no
 * place in particular (a schedule, an agent's notification, most `varys emit`) have none.
 */
export function placeOf(event: VarysEvent): string | undefined {
  return "deviceId" in event ? event.deviceId : undefined;
}

/**
 * Whether something kept for `place` (a routine, a wait) hears the event. Unset means every
 * place, and an event from no place in particular reaches every place.
 */
export function happenedIn(place: string | undefined, event: VarysEvent): boolean {
  const where = placeOf(event);
  return place === undefined || where === undefined || where === place;
}

export function timestampNow(): string {
  return new Date().toISOString();
}

/**
 * A custom event, such as one a device sent or `varys emit` names: it happened in `place`, and
 * `device` sent it, so a routine's picture of it comes from that device first.
 */
export function customEvent(event: {
  name: string;
  source?: string | undefined;
  data?: string | undefined;
  place?: string | undefined;
  device?: string | undefined;
}): CustomEvent {
  const { name, source, data, place, device } = event;
  return { type: "custom", name, source, data, deviceId: place, device, at: timestampNow() };
}
