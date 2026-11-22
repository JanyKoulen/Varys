import { describe, expect, it } from "vitest";
import { runsWhen } from "../../src/routines/runs-when.js";

describe("when a routine runs, in words", () => {
  it("says who or what sets it off", () => {
    expect(runsWhen({ on: "person_entered" })).toBe("when someone comes in");
    expect(runsWhen({ on: "person_left" })).toBe("when the room empties");
    expect(runsWhen({ on: "user_said", phrases: ["good night", "going to bed"] })).toBe(
      'when the user says "good night" or "going to bed"',
    );
    expect(runsWhen({ on: "agent_notification" })).toBe("when a coding agent sends a notification");
    expect(runsWhen({ on: "agent_notification", sources: ["claude-code", "codex"] })).toBe(
      "when claude-code or codex sends a notification",
    );
  });

  it("names sounds and the light, and any other event by its name", () => {
    expect(runsWhen({ on: "event", event: "doorbell" })).toBe("when Varys hears a doorbell");
    expect(runsWhen({ on: "event", event: "lights_on" })).toBe("when the light goes on");
    expect(runsWhen({ on: "event", event: "cat_appeared" })).toBe(
      "when Varys sees a cat coming into view",
    );
    expect(runsWhen({ on: "event", event: "build_failed" })).toBe("when build_failed happens");
  });

  it("reads schedules out", () => {
    expect(runsWhen({ on: "schedule", schedule: { every: 30 * 60_000 } })).toBe("every 30 minutes");
    expect(runsWhen({ on: "schedule", schedule: { every: 3 * 3_600_000 } })).toBe("every 3 hours");
    expect(runsWhen({ on: "schedule", schedule: { every: 86_400_000 } })).toBe("every day");
    expect(runsWhen({ on: "schedule", schedule: { every: 90_000 } })).toBe("every 90 seconds");
    expect(runsWhen({ on: "schedule", schedule: { every: 25 * 3_600_000 } })).toBe(
      "every 25 hours",
    );
    expect(runsWhen({ on: "schedule", schedule: { at: ["08:30"] } })).toBe("at 08:30 every day");
    expect(
      runsWhen({ on: "schedule", schedule: { at: ["08:30", "18:00"], days: ["sat", "sun"] } }),
    ).toBe("at 08:30 or 18:00 on sat or sun");
  });
});
