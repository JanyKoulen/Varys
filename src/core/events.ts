import { z } from "zod";

const timestamp = z.iso.datetime({ offset: true });
const deviceId = z.string().min(1).max(128);

export const personEnteredSchema = z.object({
  type: z.literal("person_entered"),
  deviceId,
  at: timestamp,
});

export const personLeftSchema = z.object({
  type: z.literal("person_left"),
  deviceId,
  at: timestamp,
});

/** `transcript` is whatever the microphone heard. Treat it as untrusted input. */
export const userSaidSchema = z.object({
  type: z.literal("user_said"),
  deviceId,
  at: timestamp,
  transcript: z.string().max(2000),
});

export const agentNotificationSchema = z.object({
  type: z.literal("agent_notification"),
  source: z.string().min(1).max(64),
  message: z.string().max(4000),
  at: timestamp,
});

export const scheduleTickSchema = z.object({
  type: z.literal("schedule_tick"),
  routine: z.string().min(1).max(128),
  at: timestamp,
});

/** Lowercase letters, digits, `_` and `-`, e.g. `lights_on` or `build-failed`. */
export const customEventNamePattern = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * An event an agent, a script or Varys itself names, e.g. `varys emit build_failed`. Routines
 * pick it up with `on: build_failed`. `data` is whoever emitted it's text: treat it as untrusted.
 */
export const customEventSchema = z.object({
  type: z.literal("custom"),
  name: z.string().regex(customEventNamePattern, "use lowercase letters, digits, _ or -"),
  /** Who emitted it, e.g. "camera" or "Claude in my-app". */
  source: z.string().min(1).max(80).optional(),
  data: z.string().max(2000).optional(),
  /** The device it happened on, if any, so a routine can attach its frame or speak there. */
  deviceId: deviceId.optional(),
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
export type AgentNotification = EventOf<"agent_notification">;
export type ScheduleTick = EventOf<"schedule_tick">;
export type CustomEvent = EventOf<"custom">;

/** Known `agent_notification` sources. Other agents may use any short string. */
export const knownNotificationSources = ["claude-code", "codex"] as const;

export const eventTypes = eventSchema.options.map(
  (option) => option.shape.type.value,
) as readonly EventType[];

export type ParseResult = { ok: true; event: VarysEvent } | { ok: false; error: string };

/** Validates untrusted input (WebSocket messages, hook payloads, CLI arguments). */
export function parseEvent(input: unknown): ParseResult {
  const result = eventSchema.safeParse(input);
  if (result.success) {
    return { ok: true, event: result.data };
  }
  return { ok: false, error: z.prettifyError(result.error) };
}

export function isEventType(value: string): value is EventType {
  return (eventTypes as readonly string[]).includes(value);
}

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

export function timestampNow(): string {
  return new Date().toISOString();
}
