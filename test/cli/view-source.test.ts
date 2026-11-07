import { describe, expect, it, vi } from "vitest";
import { createConversationLog, speakerName } from "../../src/cli/conversation-log.js";
import { audioLevel, createViewSource, describeTrigger } from "../../src/cli/view-source.js";
import { encodeJpeg } from "../../src/vision/image.js";

describe("view source", () => {
  it("says when each routine runs, in words", () => {
    expect(describeTrigger({ on: "person_entered" })).toBe("when you come in");
    expect(describeTrigger({ on: "person_left" })).toBe("when you leave");
    expect(describeTrigger({ on: "user_said", phrases: ["good night", "night night"] })).toBe(
      'when you say "good night" or "night night"',
    );
    expect(describeTrigger({ on: "agent_notification", sources: ["codex"] })).toBe(
      "when codex reports",
    );
    expect(describeTrigger({ on: "event", event: "lights_on" })).toBe("on lights_on");
    expect(describeTrigger({ on: "schedule", schedule: { every: 30 * 60_000 } })).toBe("every 30m");
    expect(describeTrigger({ on: "schedule", schedule: { every: 2 * 3_600_000 } })).toBe(
      "every 2h",
    );
    expect(
      describeTrigger({ on: "schedule", schedule: { at: ["08:30"], days: ["mon", "fri"] } }),
    ).toBe("mon, fri at 08:30");
    expect(describeTrigger({ on: "schedule", schedule: { at: ["23:00"] } })).toBe(
      "every day at 23:00",
    );
  });

  it("turns microphone audio into a level from 0 to 1", () => {
    expect(audioLevel(new Int16Array(160))).toBe(0);
    const speech = Int16Array.from({ length: 160 }, (_, index) => (index % 2 ? 3000 : -3000));
    expect(audioLevel(speech)).toBeGreaterThan(0.5);
    expect(audioLevel(speech)).toBeLessThan(1);
    expect(audioLevel(Int16Array.from({ length: 160 }, () => 32767))).toBe(1);
  });
});

describe("conversation log", () => {
  it("keeps the latest lines, flattened", () => {
    let now = 0;
    const log = createConversationLog(() => now);
    log.add("you", "what's   running?\n");
    log.add("varys", "");
    now = 5;
    for (let index = 0; index < 50; index += 1) log.add("game", `line ${index}`);
    const lines = log.lines();
    expect(lines).toHaveLength(40);
    expect(lines[0]).toEqual({ at: 5, who: "game", text: "line 10" });
    expect(createConversationLog(() => 1).lines()).toEqual([]);
    expect(speakerName("my-app, fix the zap")).toBe("my-app");
  });

  it("marks what Varys sent, started and asked, and to whom", () => {
    const log = createConversationLog(() => 7);
    log.add("varys", "run the suite", "sent", "tester");
    log.add("varys", "check my calendar", "started", "claude");
    log.add("varys", "Push to main?", "asked");
    log.add("varys", "Done.", "said");
    expect(log.lines()).toEqual([
      { at: 7, who: "varys", text: "run the suite", kind: "sent", to: "tester" },
      { at: 7, who: "varys", text: "check my calendar", kind: "started", to: "claude" },
      { at: 7, who: "varys", text: "Push to main?", kind: "asked" },
      { at: 7, who: "varys", text: "Done." },
    ]);
  });
});

describe("view source places", () => {
  it("groups devices by place, says which are on, and takes a small picture while watched", async () => {
    vi.useFakeTimers();
    try {
      const width = 64;
      const height = 32;
      const data = new Uint8Array(width * height * 3).fill(200);
      const jpeg = encodeJpeg({ width, height, data }, 80);
      const latestFrame = vi.fn(async () => jpeg);
      const source = createViewSource({
        app: () => undefined,
        places: {
          list: () =>
            [
              {
                id: "home",
                name: "desk",
                using: {
                  microphone: { id: "mac", name: "MacBook" },
                  camera: { id: "phone", name: "iPhone" },
                },
              },
              { id: "kitchen", name: "kitchen", using: { speaker: { id: "pad", name: "iPad" } } },
            ] as never,
        },
        microphones: { onAudio: () => () => {} },
        conductor: { state: () => "idle" },
        sensorStatus: (id) =>
          id === "phone"
            ? { camera: true, microphone: false }
            : id === "mac"
              ? { camera: false, microphone: true }
              : undefined,
        frames: { latestFrame } as never,
        consoleUrl: "https://10.0.0.2:8443",
        tokensToday: () => 1234,
      });
      let state = source.snapshot();
      expect(state.places).toEqual([
        {
          id: "home",
          name: "desk",
          devices: {
            microphone: { name: "MacBook", on: true },
            camera: { name: "iPhone", on: true },
          },
        },
        { id: "kitchen", name: "kitchen", devices: { speaker: { name: "iPad", on: false } } },
      ]);
      expect(state.consoleUrl).toBe("https://10.0.0.2:8443");
      expect(state.tokensToday).toBe(1234);
      expect(state.eye).toBeUndefined();

      await vi.advanceTimersByTimeAsync(1000);
      state = source.snapshot();
      expect(state.eye?.camera).toBe("iPhone");
      expect(state.eye?.pixels).toHaveLength(32 * 16);
      expect(Math.abs((state.eye?.pixels[0] ?? 0) - 200)).toBeLessThan(10);

      // Nobody watching: no more pictures are taken.
      const taken = latestFrame.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(latestFrame.mock.calls.length).toBeLessThanOrEqual(taken + 3);
      source.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("view source live panel", () => {
  it("gives the voice and what Varys says, without taking a picture", () => {
    const latestFrame = vi.fn();
    const conversation = createConversationLog(() => 1);
    conversation.add("varys", "run the suite", "sent", "tester");
    conversation.add("varys", "On it.");
    let voice: "idle" | "speaking" = "idle";
    const source = createViewSource({
      app: () => ({ conversation }) as never,
      places: {
        list: () =>
          [
            { id: "home", name: "desk", using: { microphone: { id: "mac", name: "Mac" } } },
          ] as never,
      },
      microphones: { onAudio: () => () => {} },
      conductor: { state: () => voice },
      frames: { latestFrame } as never,
    });
    expect(source.live()).toEqual({ voice: "ready", levels: Array(12).fill(0) });
    voice = "speaking";
    expect(source.live()).toMatchObject({ voice: "speaking", said: "On it." });
    expect(latestFrame).not.toHaveBeenCalled();
    source.close();
  });

  it("says when no microphone is on", () => {
    const source = createViewSource({
      app: () => undefined,
      places: { list: () => [{ id: "home", name: "desk", using: {} }] as never },
      microphones: { onAudio: () => () => {} },
      conductor: { state: () => "talking" },
    });
    expect(source.live().voice).toBe("no mic");
    source.close();
  });
});
