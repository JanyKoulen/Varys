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

export const eventSchema = z.discriminatedUnion("type", [
  personEnteredSchema,
  personLeftSchema,
  userSaidSchema,
  agentNotificationSchema,
  scheduleTickSchema,
]);

export type VarysEvent = z.infer<typeof eventSchema>;
export type EventType = VarysEvent["type"];
export type EventOf<T extends EventType> = Extract<VarysEvent, { type: T }>;

export type PersonEntered = EventOf<"person_entered">;
export type PersonLeft = EventOf<"person_left">;
export type UserSaid = EventOf<"user_said">;
export type AgentNotification = EventOf<"agent_notification">;
export type ScheduleTick = EventOf<"schedule_tick">;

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

export function timestampNow(): string {
  return new Date().toISOString();
}
