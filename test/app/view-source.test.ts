import { describe, expect, it, vi } from "vitest";
import { audioLevel, createViewSource, describeTrigger } from "../../src/app/view-source.js";
import { createConversationLog, speakerName } from "../../src/conversation/conversation-log.js";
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
    expect(speakerName("your Varys chat")).toBe("Varys chat");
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
      app: () => ({ conversation, agents: { active: () => [] } }) as never,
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

describe("view source switchboard", () => {
  it("lists the agents and the messages that just went to and from them", () => {
    let now = 100_000;
    const conversation = createConversationLog(() => now);
    conversation.add("varys", "run the tests", "sent", "site");
    now += 3000;
    conversation.add("site", "42 passed.");
    conversation.add("you", "thanks");
    const source = createViewSource({
      app: () =>
        ({
          conversation,
          agents: {
            active: () => [
              { name: "site, run the tests", state: "waiting" },
              { name: "old", state: "ended" },
              { name: "notes", state: "working" },
            ],
          },
        }) as never,
      places: { list: () => [] as never },
      microphones: { onAudio: () => () => {} },
      conductor: { state: () => "idle" },
      now: () => now,
    });
    expect(source.live()).toMatchObject({
      agents: [
        { name: "site", state: "waiting" },
        { name: "notes", state: "working" },
      ],
      moves: [
        { at: 100_000, agent: "site", way: "out" },
        { at: 103_000, agent: "site", way: "back" },
      ],
    });
    now += 30_000;
    const later = source.live();
    expect(later.moves).toBeUndefined();
    expect(later.agents?.map((agent) => agent.name)).toEqual(["site", "notes"]);
    source.close();
  });
});

describe("view source eye for the console", () => {
  it("sends a small picture with the faces and sounds, or nothing with no camera", async () => {
    const width = 1280;
    const height = 720;
    const jpeg = encodeJpeg(
      { width, height, data: new Uint8Array(width * height * 3).fill(90) },
      80,
    );
    let camera: { id: string; name: string } | undefined = { id: "phone", name: "iPhone" };
    const source = createViewSource({
      app: () => undefined,
      places: { list: () => [{ id: "home", name: "desk", using: { camera } }] as never },
      microphones: { onAudio: () => () => {} },
      conductor: { state: () => "idle" },
      frames: { latestFrame: async () => jpeg } as never,
      hearing: () => ["speech"],
      faces: {
        boxes: () => [{ box: { x: 0.4, y: 0.2, width: 0.2, height: 0.3 }, you: true }],
        ready: () => true,
      },
      now: () => 5,
    });
    const eye = await source.eye();
    expect(eye).toMatchObject({
      camera: "iPhone",
      faces: [{ x: 0.4, y: 0.2, width: 0.2, height: 0.3, you: true }],
      knowsYou: true,
      hears: ["speech"],
      at: 5,
    });
    expect(eye?.image.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(eye?.image.length).toBeLessThan(60_000);
    camera = undefined;
    expect(await source.eye()).toBeUndefined();
    source.close();
  });

  it("sends a frame as small as a phone's as it came, without decoding it", async () => {
    const width = 640;
    const height = 360;
    const jpeg = encodeJpeg(
      { width, height, data: new Uint8Array(width * height * 3).fill(90) },
      80,
    );
    const source = createViewSource({
      app: () => undefined,
      places: {
        list: () => [
          { id: "home", name: "desk", using: { camera: { id: "phone", name: "iPhone" } } },
        ],
      } as never,
      microphones: { onAudio: () => () => {} },
      conductor: { state: () => "idle" },
      frames: { latestFrame: async () => jpeg } as never,
      now: () => 5,
    });
    const eye = await source.eye();
    expect(eye?.image).toBe(`data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`);
    source.close();
  });
});

describe("view source glance", () => {
  it("keeps what each session said before, and when it finished", () => {
    let now = 1000;
    let agent: { id: string; name: string; state: string; note: string; lastActive: number } = {
      id: "a1",
      name: "game",
      state: "working",
      note: "make a pause menu",
      lastActive: 0,
    };
    const source = createViewSource({
      app: () =>
        ({
          agents: { active: () => [{ ...agent, lastActive: now }] },
          shelf: { entries: () => [] },
          routines: () => [],
          conversation: createConversationLog(() => now),
        }) as never,
      places: { list: () => [] as never },
      microphones: { onAudio: () => () => {} },
      conductor: { state: () => "idle" },
      now: () => now,
    });
    expect(source.snapshot().sessions[0]?.steps).toBeUndefined();
    agent = { ...agent, note: "Read src/menu.ts" };
    source.snapshot();
    now = 5000;
    agent = { ...agent, state: "waiting", note: "Added the pause menu." };
    const done = source.snapshot().sessions[0];
    expect(done?.steps).toEqual(["make a pause menu", "Read src/menu.ts"]);
    expect(done?.doneAt).toBe(5000);
    agent = { ...agent, state: "working", note: "now the settings" };
    expect(source.snapshot().sessions[0]?.doneAt).toBeUndefined();
    source.close();
  });
});

describe("view source day tape", () => {
  it("passes on only today's marks", () => {
    const now = new Date(2026, 10, 7, 15, 0).getTime();
    const yesterday = new Date(2026, 10, 6, 23, 0).getTime();
    const source = createViewSource({
      app: () => undefined,
      places: { list: () => [] as never },
      microphones: { onAudio: () => () => {} },
      conductor: { state: () => "idle" },
      marks: () => [
        { at: yesterday, kind: "seen" },
        { at: now - 60_000, kind: "done" },
      ],
      now: () => now,
    });
    expect(source.snapshot().today).toEqual([{ at: now - 60_000, kind: "done" }]);
    source.close();
  });
});
