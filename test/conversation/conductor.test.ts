import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConductor } from "../../src/conversation/conductor.js";

describe("conductor", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps one state per device, with a question above everything else", () => {
    const conductor = createConductor();
    const changes: string[] = [];
    conductor.onChange((deviceId, state) => changes.push(`${deviceId} ${state}`));
    expect(conductor.state("phone")).toBe("idle");
    const talking = conductor.enter("phone", "talking");
    const working = conductor.enter("phone", "working");
    const asking = conductor.enter("phone", "asking");
    expect(conductor.state("phone")).toBe("asking");
    expect(conductor.state("laptop")).toBe("idle");
    asking();
    working();
    talking();
    // Releasing twice changes nothing.
    talking();
    expect(changes).toEqual([
      "phone talking",
      "phone working",
      "phone asking",
      "phone working",
      "phone talking",
      "phone idle",
    ]);
  });

  it("sends the microphone to the wake word, the conversation or the answer", () => {
    const conductor = createConductor();
    expect(conductor.mic("phone")).toBe("wake word");
    const talking = conductor.enter("phone", "talking");
    expect(conductor.mic("phone")).toBe("conversation");
    // A question the conversation hears itself leaves the microphone with it.
    const heard = conductor.enter("phone", "asking");
    expect(conductor.mic("phone")).toBe("conversation");
    heard();
    const answer = conductor.enter("phone", "asking", { mic: "answer" });
    expect(conductor.mic("phone")).toBe("answer");
    answer();
    talking();
    expect(conductor.mic("phone")).toBe("wake word");
  });

  it("holds a state a little longer when asked to", async () => {
    const conductor = createConductor();
    const asking = conductor.enter("phone", "asking", { mic: "answer" });
    asking(8000);
    // The answer listener is done at once; the state lingers.
    expect(conductor.mic("phone")).toBe("wake word");
    expect(conductor.state("phone")).toBe("asking");
    await vi.advanceTimersByTimeAsync(8000);
    expect(conductor.state("phone")).toBe("idle");
  });

  it("takes turns on one device and speaks on others at the same time", async () => {
    const conductor = createConductor();
    const order: string[] = [];
    const turn = (deviceId: string, name: string, ms: number) =>
      conductor.turn(deviceId, async () => {
        order.push(`${name} starts`);
        expect(conductor.state(deviceId)).toBe("speaking");
        await new Promise((resolve) => setTimeout(resolve, ms));
        order.push(`${name} ends`);
        return name;
      });
    const first = turn("phone", "news", 300);
    const second = turn("phone", "question", 100);
    const elsewhere = turn("laptop", "other", 100);
    await vi.advanceTimersByTimeAsync(500);
    expect(await first).toBe("news");
    expect(await second).toBe("question");
    expect(await elsewhere).toBe("other");
    expect(order).toEqual([
      "news starts",
      "other starts",
      "other ends",
      "news ends",
      "question starts",
      "question ends",
    ]);
    expect(conductor.state("phone")).toBe("idle");
  });

  it("goes on after a turn that fails and settles once all are done", async () => {
    const conductor = createConductor();
    const failed = conductor.turn("phone", async () => {
      throw new Error("speaker gone");
    });
    const next = conductor.turn("phone", async () => "said");
    await expect(failed).rejects.toThrow("speaker gone");
    expect(await next).toBe("said");
    let settled = false;
    void conductor
      .turn(undefined, () => new Promise((resolve) => setTimeout(resolve, 100)))
      .then(() => {});
    void conductor.settled().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(true);
  });
});
