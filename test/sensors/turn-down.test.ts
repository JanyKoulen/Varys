import { afterEach, describe, expect, it, vi } from "vitest";
import { createTurnDown } from "../../src/sensors/turn-down.js";

afterEach(() => {
  vi.useRealTimers();
});

/** A device playing music at 0.8, that can stop answering for a while. */
function device() {
  const state = { level: 0.8, answers: true };
  const check = () => {
    if (!state.answers) throw new Error("the speaker can't be reached");
  };
  const lines: string[] = [];
  const turnDown = createTurnDown(
    {
      playing: async () => true,
      read: async () => {
        check();
        return state.level;
      },
      write: async (level) => {
        check();
        state.level = level;
      },
    },
    { log: (line) => lines.push(line), retryMs: 1000 },
  );
  return { state, lines, turnDown };
}

describe("turning a device's music down", () => {
  it("goes back up once the device answers again, saying once that it couldn't", async () => {
    vi.useFakeTimers();
    const t = device();
    await t.turnDown(true);
    expect(t.state.level).toBe(0.2);
    t.state.answers = false;
    await t.turnDown(false);
    expect(t.turnDown.down).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    t.state.answers = true;
    await vi.advanceTimersByTimeAsync(4000);
    expect(t.state.level).toBe(0.8);
    expect(t.turnDown.down).toBe(false);
    expect(t.lines).toEqual(["couldn't change the volume: the speaker can't be reached"]);
  });

  it("keeps a volume the user set while it couldn't go back up", async () => {
    vi.useFakeTimers();
    const t = device();
    await t.turnDown(true);
    t.state.answers = false;
    await t.turnDown(false);
    t.state.answers = true;
    t.state.level = 0.5;
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.state.level).toBe(0.5);
    expect(t.turnDown.down).toBe(false);
  });
});
