import { describe, expect, it, vi } from "vitest";
import { createConversationLog, speakerName } from "../../src/cli/conversation-log.js";
import type { Routed } from "../../src/cli/conversation-router.js";
import { createTypedInput } from "../../src/cli/typed-input.js";
import { audioLevel, describeTrigger } from "../../src/cli/view-source.js";
import { unheardSpeech } from "../../src/voice/speech.js";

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
});

describe("typed input", () => {
  function setup(routed: (words: string) => Routed) {
    const said: string[] = [];
    const logs: string[] = [];
    const states: boolean[] = [];
    const speeches = [] as ReturnType<typeof unheardSpeech>[];
    const typed = createTypedInput({
      route: async (words, state) => {
        states.push(state.working);
        return routed(words);
      },
      speak: async (text) => {
        said.push(text);
      },
      startSpeech: () => {
        const speech = unheardSpeech();
        speeches.push(speech);
        return speech;
      },
      log: (line) => logs.push(line),
    });
    return { typed, said, logs, states, speeches };
  }

  it("says Varys's own reply", async () => {
    const { typed, said } = setup(() => ({ say: "Told my-game." }));
    await typed.submit("tell my-game hi");
    expect(said).toEqual(["Told my-game."]);
  });

  it("says Claude's answer as it is written, and stops it when asked", async () => {
    let release = () => {};
    const { typed, said, states, speeches } = setup((words) =>
      words === "stop"
        ? { stop: true }
        : {
            answer: (onText, signal) =>
              new Promise<string>((resolve) => {
                onText("Looking. ");
                release = () => resolve("Looking. Found it.");
                signal.addEventListener("abort", () => resolve(""));
              }),
          },
    );
    await typed.submit("find the bug");
    await vi.waitFor(() => expect(speeches).toHaveLength(1));
    await typed.submit("stop");
    expect(states).toEqual([false, true]);
    expect(said).toEqual(["Okay, I stopped."]);
    await speeches[0]?.done;
    expect(speeches[0]?.stopped).toBe(true);
    release();

    await typed.submit("find it again");
    await vi.waitFor(() => expect(speeches).toHaveLength(2));
    release();
    await speeches[1]?.done;
    expect(speeches[1]?.said()).toBe("Looking. Found it.");
  });
});
