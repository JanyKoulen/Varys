import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTurnTaker, type Turn } from "../../src/cli/turn-taker.js";

describe("turn taker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A microphone that hears close speech while `talking` is true. */
  function setup(options: { vouchFirst?: boolean; canTell?: boolean } = {}) {
    let talking = false;
    let lastCloseAt: number | undefined;
    const over: Turn[] = [];
    const turns = createTurnTaker({
      now: () => Date.now(),
      lastCloseAt: () => (talking ? Date.now() : lastCloseAt),
      canTell: () => options.canTell ?? true,
      vouchFirst: options.vouchFirst ?? false,
      pollMs: 100,
      onOver: (turn) => over.push(turn),
    });
    const talk = (on: boolean) => {
      if (talking && !on) lastCloseAt = Date.now();
      talking = on;
    };
    return { turns, over, talk };
  }

  it("gathers what is said with a pause in it into one turn, and ends it once the user stops", async () => {
    const { turns, over, talk } = setup();
    talk(true);
    turns.heard("check the build");
    await vi.advanceTimersByTimeAsync(800);
    turns.heard("and the tests too.");
    talk(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(over).toEqual([]);
    expect(turns.open?.text).toBe("check the build and the tests too.");

    await vi.advanceTimersByTimeAsync(1000);
    expect(over.map((turn) => turn.text)).toEqual(["check the build and the tests too."]);
    expect(turns.open).toBeUndefined();
    expect(turns.last).toBe(over[0]);
  });

  it("holds a hand-off made while the user still talks until they stop and Varys decides", async () => {
    const { turns, over, talk } = setup();
    talk(true);
    turns.heard("can you check");
    let told: string | undefined;
    void turns.handedOn("can you check").then((result) => {
      told = result.context ?? result.say;
    });
    await vi.advanceTimersByTimeAsync(2000);
    turns.heard(" the deployment logs");
    talk(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(over).toEqual([]);

    await vi.advanceTimersByTimeAsync(500);
    expect(over.map((turn) => [turn.text, turn.handedOn])).toEqual([
      ["can you check the deployment logs", true],
    ]);
    expect(told).toBeUndefined();
    const [turn] = over;
    if (turn !== undefined) turns.answer(turn, { say: "", context: "Say nothing." });
    await vi.advanceTimersByTimeAsync(0);
    expect(told).toBe("Say nothing.");
  });

  it("takes words handed on before their transcript came as the turn's words", async () => {
    const { turns, over } = setup();
    void turns.handedOn("what's the weather");
    await vi.advanceTimersByTimeAsync(200);
    expect(over.map((turn) => turn.text)).toEqual(["what's the weather"]);
  });

  it("passes on a hand-off at once when the user's words have stopped coming", async () => {
    const { turns, over, talk } = setup();
    talk(true);
    turns.heard("check the build and the tests");
    talk(false);
    await vi.advanceTimersByTimeAsync(1000);
    void turns.handedOn("check the build and the tests");
    await vi.advanceTimersByTimeAsync(0);
    expect(over.map((turn) => turn.text)).toEqual(["check the build and the tests"]);
  });

  it("catches the user's last words when they come just after the hand-off", async () => {
    const { turns, over, talk } = setup();
    talk(true);
    talk(false);
    await vi.advanceTimersByTimeAsync(1000);
    turns.heard("play some");
    void turns.handedOn("play some");
    await vi.advanceTimersByTimeAsync(100);
    turns.heard(" jazz.");
    expect(over).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(over.map((turn) => turn.text)).toEqual(["play some jazz."]);
  });

  it("vouches for the words that opened the conversation, and only those", async () => {
    const { turns, over } = setup({ vouchFirst: true });
    turns.heard("play some jazz.");
    await vi.advanceTimersByTimeAsync(3000);
    turns.heard("and louder.");
    await vi.advanceTimersByTimeAsync(3000);
    expect(over.map((turn) => turn.vouched)).toEqual([true, false]);
  });

  it("goes by the words alone where nothing hears the microphone", async () => {
    const { turns, over } = setup({ canTell: false });
    turns.heard("check the build");
    await vi.advanceTimersByTimeAsync(2000);
    expect(over).toEqual([]);
    await vi.advanceTimersByTimeAsync(600);
    expect(over).toHaveLength(1);
  });

  it("once closed, watches nothing more and tells waiting hand-offs to say nothing", async () => {
    const { turns, over, talk } = setup();
    talk(true);
    turns.heard("so anyway");
    const told = turns.handedOn("so anyway");
    turns.close();
    expect(await told).toEqual({ say: "" });
    talk(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(over).toEqual([]);
  });
});
