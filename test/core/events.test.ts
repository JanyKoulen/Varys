import { describe, expect, it } from "vitest";
import {
  customEvent,
  eventSchema,
  happenedIn,
  placeOf,
  reservedEventNames,
  timestampNow,
  type VarysEvent,
} from "../../src/core/events.js";

const at = "2026-10-18T08:30:00.000Z";

describe("eventSchema", () => {
  it.each([
    { type: "person_entered", deviceId: "laptop-camera", at },
    { type: "person_left", deviceId: "laptop-camera", at },
    { type: "user_said", deviceId: "phone-1", at, transcript: "create an issue about the build" },
    { type: "agent_notification", source: "claude-code", message: "refactor done", at },
    { type: "agent_notification", source: "some-other-agent", message: "", at },
    { type: "schedule_tick", routine: "check-email", at },
  ])("accepts $type", (input) => {
    expect(eventSchema.safeParse(input)).toMatchObject({ success: true, data: input });
  });

  it("accepts timestamps with an offset", () => {
    const result = eventSchema.safeParse({
      type: "person_left",
      deviceId: "cam",
      at: "2026-10-18T10:30:00+02:00",
    });
    expect(result.success).toBe(true);
  });

  it("strips unknown fields", () => {
    const result = eventSchema.safeParse({
      type: "person_entered",
      deviceId: "cam",
      at,
      extra: "x",
    });
    expect(result.data).toEqual({ type: "person_entered", deviceId: "cam", at });
  });

  it.each([
    ["an unknown type", { type: "door_opened", deviceId: "cam", at }],
    ["a missing field", { type: "user_said", deviceId: "cam", at }],
    ["an empty device id", { type: "person_entered", deviceId: "", at }],
    ["a malformed timestamp", { type: "person_entered", deviceId: "cam", at: "yesterday" }],
    ["a wrong field type", { type: "schedule_tick", routine: 42, at }],
    [
      "an oversized transcript",
      { type: "user_said", deviceId: "cam", at, transcript: "a".repeat(2001) },
    ],
    ["a non-object", "person_entered"],
    ["null", null],
  ])("rejects %s", (_label, input) => {
    expect(eventSchema.safeParse(input).success).toBe(false);
  });
});

describe("reservedEventNames", () => {
  it("keeps every one of Varys's own event types from custom events", () => {
    const types = eventSchema.def.options.flatMap((option) => option.shape.type.def.values);
    expect(types.filter((type) => !reservedEventNames.includes(type))).toEqual([]);
  });
});

describe("timestampNow", () => {
  it("produces a timestamp events accept", () => {
    const result = eventSchema.safeParse({
      type: "person_entered",
      deviceId: "cam",
      at: timestampNow(),
    });
    expect(result.success).toBe(true);
  });
});

describe("places", () => {
  const at = new Date(0).toISOString();
  const inGarage: VarysEvent = { type: "person_entered", deviceId: "garage", at };
  const fromNowhere: VarysEvent = { type: "schedule_tick", routine: "plants", at };

  it("reads where an event happened", () => {
    expect(placeOf(inGarage)).toBe("garage");
    expect(placeOf(fromNowhere)).toBeUndefined();
  });

  it("lets a place hear its own events and those from no place in particular", () => {
    expect(happenedIn("garage", inGarage)).toBe(true);
    expect(happenedIn("desk", inGarage)).toBe(false);
    expect(happenedIn(undefined, inGarage)).toBe(true);
    expect(happenedIn("desk", fromNowhere)).toBe(true);
  });
});

describe("customEvent", () => {
  it("puts it in the place it happened, from the device that sent it, with no place made up", () => {
    const sent = customEvent({ name: "doorbell_pressed", source: "Front door", device: "door" });
    expect(eventSchema.parse(sent)).toEqual(sent);
    expect(sent).toMatchObject({ type: "custom", device: "door", deviceId: undefined });
    expect(placeOf(sent)).toBeUndefined();
    expect(customEvent({ name: "doorbell_pressed", place: "porch", device: "door" })).toMatchObject(
      { deviceId: "porch", device: "door" },
    );
  });
});
