import { describe, expect, it } from "vitest";
import { eventTypes, isEventType, parseEvent, timestampNow } from "../../src/core/events.js";

const at = "2026-10-18T08:30:00.000Z";

describe("parseEvent", () => {
  it.each([
    { type: "person_entered", deviceId: "laptop-camera", at },
    { type: "person_left", deviceId: "laptop-camera", at },
    { type: "user_said", deviceId: "phone-1", at, transcript: "create an issue about the build" },
    { type: "agent_notification", source: "claude-code", message: "refactor done", at },
    { type: "agent_notification", source: "some-other-agent", message: "", at },
    { type: "schedule_tick", routine: "check-email", at },
  ])("accepts $type", (input) => {
    const result = parseEvent(input);
    expect(result).toEqual({ ok: true, event: input });
  });

  it("accepts timestamps with an offset", () => {
    const result = parseEvent({
      type: "person_left",
      deviceId: "cam",
      at: "2026-10-18T10:30:00+02:00",
    });
    expect(result.ok).toBe(true);
  });

  it("strips unknown fields", () => {
    const result = parseEvent({ type: "person_entered", deviceId: "cam", at, extra: "x" });
    expect(result).toEqual({ ok: true, event: { type: "person_entered", deviceId: "cam", at } });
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
    const result = parseEvent(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.length).toBeGreaterThan(0);
    }
  });
});

describe("event types", () => {
  it("lists every event type", () => {
    expect([...eventTypes].sort()).toEqual([
      "agent_notification",
      "custom",
      "person_entered",
      "person_left",
      "schedule_tick",
      "user_said",
    ]);
  });

  it("recognises event type names", () => {
    expect(isEventType("person_entered")).toBe(true);
    expect(isEventType("door_opened")).toBe(false);
  });
});

describe("timestampNow", () => {
  it("produces a timestamp events accept", () => {
    const result = parseEvent({ type: "person_entered", deviceId: "cam", at: timestampNow() });
    expect(result.ok).toBe(true);
  });
});
