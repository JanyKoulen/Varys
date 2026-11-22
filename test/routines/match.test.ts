import { describe, expect, it } from "vitest";
import type { VarysEvent } from "../../src/core/events.js";
import { createCooldowns, matchRoutines } from "../../src/routines/match.js";
import type { Routine, Trigger } from "../../src/routines/routine.js";

const at = "2026-10-18T08:30:00.000Z";

function routine(name: string, trigger: Trigger, extra: Partial<Routine> = {}): Routine {
  return {
    name,
    trigger,
    instructions: "Do the thing.",
    tools: [],
    attachFrame: false,
    cooldownMs: 0,
    timeoutMs: 120_000,
    enabled: true,
    ...extra,
  };
}

const routines = [
  routine("walk-in", { on: "person_entered" }),
  routine("desk-only", { on: "person_entered" }, { place: "desk" }),
  routine("disabled", { on: "person_entered" }, { enabled: false }),
  routine("leave", { on: "person_left" }),
  routine("talk", { on: "user_said" }),
  routine("good-night", { on: "user_said", phrases: ["good night"] }),
  routine("codex-done", { on: "agent_notification", sources: ["codex"] }),
  routine("any-agent", { on: "agent_notification" }),
  routine("email", { on: "schedule", schedule: { every: 3_600_000 } }),
  routine("lights", { on: "event", event: "lights_on" }),
  routine("desk-lights", { on: "event", event: "lights_on" }, { place: "desk" }),
  routine("desk-email", { on: "schedule", schedule: { every: 3_600_000 } }, { place: "desk" }),
  routine("build", { on: "event", event: "build_failed" }),
];

function names(event: VarysEvent): string[] {
  return matchRoutines(event, routines).map((match) => match.name);
}

describe("matchRoutines", () => {
  it("matches presence events, and a place's routines only for what happens there", () => {
    expect(names({ type: "person_entered", deviceId: "garage", at })).toEqual(["walk-in"]);
    expect(names({ type: "person_entered", deviceId: "desk", at })).toEqual([
      "walk-in",
      "desk-only",
    ]);
    expect(names({ type: "person_left", deviceId: "garage", at })).toEqual(["leave"]);
  });

  it("prefers routines whose phrase was said", () => {
    const said = (transcript: string) =>
      names({ type: "user_said", deviceId: "mic", at, transcript });
    expect(said("Good night, Varys!")).toEqual(["good-night"]);
    expect(said("what's the weather")).toEqual(["talk"]);
    expect(said("goodnightly")).toEqual(["talk"]);
    expect(said("Okay Varys, could you say good night to everyone")).toEqual(["talk"]);
  });

  it("takes a phrase at the start or end of what was said, not inside a longer request", () => {
    const play = [
      routine("play", { on: "user_said", phrases: ["play"] }),
      routine("talk", { on: "user_said" }),
    ];
    const said = (transcript: string) =>
      matchRoutines({ type: "user_said", deviceId: "mic", at, transcript }, play).map(
        (match) => match.name,
      );
    expect(said("Varys, could you play That Is Home by Usher")).toEqual(["play"]);
    expect(said("play")).toEqual(["play"]);
    expect(said("Varys, could you open HBO and play the latest episode")).toEqual(["talk"]);
    expect(
      matchRoutines(
        { type: "user_said", deviceId: "mic", at, transcript: "I'm off to bed, good night Varys" },
        routines,
      ).map((match) => match.name),
    ).toEqual(["good-night"]);
  });

  it("fires a phrase that starts or ends with words like let's, please, now or Varys", () => {
    const fires = (phrase: string, transcript: string) =>
      matchRoutines({ type: "user_said", deviceId: "mic", at, transcript }, [
        routine("phrase", { on: "user_said", phrases: [phrase] }),
      ]).length === 1;
    expect(fires("let's go", "Let's go.")).toBe(true);
    expect(fires("ok bye", "OK, bye!")).toBe(true);
    expect(fires("please stop", "Please stop.")).toBe(true);
    expect(fires("start the movie now", "Start the movie now")).toBe(true);
    expect(fires("good night varys", "Good night, Varys.")).toBe(true);
    expect(fires("good night varys", "Varys, good night")).toBe(true);
    expect(fires("thanks", "Thanks!")).toBe(true);
    expect(fires("let's go", "Let's not go anywhere tonight")).toBe(false);
  });

  it("filters agent notifications by source", () => {
    const note = (source: string) =>
      names({ type: "agent_notification", source, message: "done", at });
    expect(note("codex")).toEqual(["codex-done", "any-agent"]);
    expect(note("claude-code")).toEqual(["any-agent"]);
  });

  it("matches custom events by name and place", () => {
    expect(names({ type: "custom", name: "lights_on", deviceId: "desk", at })).toEqual([
      "lights",
      "desk-lights",
    ]);
    // An event from nowhere in particular reaches every place.
    expect(names({ type: "custom", name: "lights_on", at })).toEqual(["lights", "desk-lights"]);
    expect(names({ type: "custom", name: "build_failed", data: "3 tests", at })).toEqual(["build"]);
    expect(names({ type: "custom", name: "doorbell", at })).toEqual([]);
  });

  it("matches schedule ticks by routine name", () => {
    expect(names({ type: "schedule_tick", routine: "email", at })).toEqual(["email"]);
    expect(names({ type: "schedule_tick", routine: "walk-in", at })).toEqual([]);
  });
});

describe("cooldowns", () => {
  it("blocks a routine until its cooldown has passed", () => {
    let now = 0;
    const cooldowns = createCooldowns(() => now);
    const walkIn = routine("walk-in", { on: "person_entered" }, { cooldownMs: 1000 });
    const leave = routine("leave", { on: "person_left" });

    expect(cooldowns.tryStart(walkIn)).toBe(true);
    now = 999;
    expect(cooldowns.tryStart(walkIn)).toBe(false);
    expect(cooldowns.tryStart(leave)).toBe(true);
    now = 1000;
    expect(cooldowns.tryStart(walkIn)).toBe(true);
  });
});
