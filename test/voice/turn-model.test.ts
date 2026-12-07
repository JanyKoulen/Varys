import { describe, expect, it } from "vitest";
import type { FloatTensor } from "../../src/core/onnx.js";
import { createTurnEnd, createTurnModel, type TurnModel } from "../../src/voice/turn-model.js";

describe("createTurnModel", () => {
  it("gives the model 80 by 800 features of the audio and reads how sure it is", async () => {
    const inputs: FloatTensor[] = [];
    const model = createTurnModel({
      run: async (input) => {
        inputs.push(input);
        return { logits: { data: Float32Array.from([0.83]), dims: [1, 1] } };
      },
    });
    const sure = await model.finished([new Int16Array(1600).fill(8000), new Int16Array(1600)]);
    expect(sure).toBeCloseTo(0.83);
    expect(inputs[0]?.dims).toEqual([1, 80, 800]);
    expect(inputs[0]?.data).toHaveLength(80 * 800);
  });
});

describe("createTurnEnd", () => {
  function setup(sure: () => Promise<number>) {
    let now = 10_000;
    let lastCloseAt: number | undefined;
    const asked: number[] = [];
    const lines: string[] = [];
    const model: TurnModel = {
      finished: async () => {
        asked.push(now);
        return sure();
      },
    };
    const turnEnd = createTurnEnd({
      model,
      hearing: {
        lastCloseAt: () => lastCloseAt,
        audioSince: () => [new Int16Array(160)],
      },
      now: () => now,
      trace: (line) => lines.push(line),
    });
    return {
      turnEnd,
      asked,
      lines,
      talk: () => {
        lastCloseAt = now;
      },
      wait: (ms: number) => {
        now += ms;
      },
    };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("asks once the user has paused a moment, once a pause, and keeps the answer", async () => {
    const s = setup(async () => 0.2);
    expect(s.turnEnd.finished(0)).toBeUndefined();
    s.talk();
    s.wait(100);
    expect(s.turnEnd.finished(0)).toBeUndefined();
    expect(s.asked).toEqual([]);
    s.wait(150);
    expect(s.turnEnd.finished(0)).toBeUndefined();
    await settle();
    expect(s.turnEnd.finished(0)).toBe(false);
    expect(s.turnEnd.finished(0)).toBe(false);
    expect(s.asked).toHaveLength(1);
    expect(s.lines).toEqual([expect.stringMatching(/^sounds like more is coming \(20%/)]);

    // They talk again: the next pause is heard afresh.
    s.talk();
    s.wait(300);
    expect(s.turnEnd.finished(0)).toBeUndefined();
    await settle();
    expect(s.asked).toHaveLength(2);
  });

  it("hears the user done once the model is at least half sure", async () => {
    const s = setup(async () => 0.5);
    s.talk();
    s.wait(300);
    s.turnEnd.finished(0);
    await settle();
    expect(s.turnEnd.finished(0)).toBe(true);
  });

  it("says nothing when the model fails, and tells the trace", async () => {
    const s = setup(async () => {
      throw new Error("model broke");
    });
    s.talk();
    s.wait(300);
    s.turnEnd.finished(0);
    await settle();
    expect(s.turnEnd.finished(0)).toBeUndefined();
    expect(s.lines).toEqual(["couldn't hear whether you were done: model broke"]);
  });
});
