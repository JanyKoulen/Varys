import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createStayingOpen,
  limitGraceMs,
  type StayingOpenParts,
  unansweredMs,
  windDownQuietMs,
} from "../../src/conversation/staying-open.js";

const quietMs = 60_000;
const maxMs = 10 * 60_000;

describe("staying open", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(overrides: Partial<StayingOpenParts> = {}) {
    const closed: string[] = [];
    const closingWhenDone: string[] = [];
    const told: string[] = [];
    let claudeAsked = false;
    let speaking = false;
    let working = false;
    let lastHeardAt: number | undefined;
    const open = createStayingOpen({
      quietMs,
      maxMs,
      hardMaxMs: 3 * maxMs,
      claudeAsked: () => claudeAsked,
      speaking: () => speaking,
      working: () => working,
      lastHeardAt: () => lastHeardAt,
      close: (reason) => closed.push(reason),
      closeWhenDone: (reason) => closingWhenDone.push(reason),
      tell: (text) => told.push(text),
      step: () => {},
      now: Date.now,
      ...overrides,
    });
    return {
      open,
      closed,
      closingWhenDone,
      told,
      set: (state: {
        claudeAsked?: boolean;
        speaking?: boolean;
        working?: boolean;
        heard?: boolean;
      }) => {
        claudeAsked = state.claudeAsked ?? claudeAsked;
        speaking = state.speaking ?? speaking;
        working = state.working ?? working;
        if (state.heard === true) lastHeardAt = Date.now();
      },
    };
  }

  it("closes once nobody spoke for the quiet time, and Varys answering starts it again", async () => {
    const t = setup();
    await vi.advanceTimersByTimeAsync(quietMs - 1000);
    t.open.restart();
    await vi.advanceTimersByTimeAsync(quietMs - 1);
    expect(t.closed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.closed).toEqual(["nobody spoke for 60s"]);
  });

  it("lets what Varys doesn't answer hold it open only for so long", async () => {
    const t = setup();
    // Music in the room: words keep coming, and Varys answers none of them.
    for (let at = 0; at < quietMs + unansweredMs; at += 10_000) {
      await vi.advanceTimersByTimeAsync(10_000);
      t.set({ heard: true });
      t.open.restart("heard");
    }
    expect(t.closed).toEqual([
      "Varys didn't answer what it heard for 120s, so it was likely music, TV or other people",
    ]);
  });

  it("stays open while something holds it, and the quiet time starts again once it is done", async () => {
    const t = setup();
    const release = t.open.hold();
    expect(t.open.held).toBe(true);
    await vi.advanceTimersByTimeAsync(2 * quietMs);
    expect(t.closed).toEqual([]);
    release("answered");
    // Twice is once.
    release("answered");
    expect(t.open.held).toBe(false);
    await vi.advanceTimersByTimeAsync(quietMs);
    expect(t.closed).toEqual(["nobody spoke for 60s"]);
  });

  it("closes sooner while it waits for the answer to a question of its own", async () => {
    const t = setup();
    t.open.shorten({ ms: 10_000, reason: 'nobody answered "Was that for me?"' });
    t.open.restart();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.closed).toEqual(['nobody answered "Was that for me?"']);
  });

  it("goes back to the usual quiet time once the answer came", async () => {
    const t = setup();
    t.open.shorten({ ms: 10_000, reason: "unanswered" });
    t.open.restart();
    t.open.shorten(undefined);
    t.open.restart();
    await vi.advanceTimersByTimeAsync(quietMs - 1);
    expect(t.closed).toEqual([]);
  });

  it("past its time, closes at the next pause, after what Varys is saying", async () => {
    const t = setup();
    for (let at = 0; at < maxMs; at += 20_000) {
      await vi.advanceTimersByTimeAsync(20_000);
      t.open.restart();
    }
    t.set({ speaking: true });
    await vi.advanceTimersByTimeAsync(windDownQuietMs);
    expect(t.closed).toEqual([]);
    t.set({ speaking: false });
    await vi.advanceTimersByTimeAsync(windDownQuietMs);
    expect(t.closed).toEqual(["it went quiet for 30s after the 10 minute mark"]);
  });

  it("past its time, gives a question Claude asked the usual time for an answer", async () => {
    const t = setup();
    t.set({ claudeAsked: true });
    for (let at = 0; at < maxMs; at += 20_000) {
      await vi.advanceTimersByTimeAsync(20_000);
      t.open.restart();
    }
    await vi.advanceTimersByTimeAsync(windDownQuietMs);
    expect(t.closed).toEqual([]);
    await vi.advanceTimersByTimeAsync(quietMs - windDownQuietMs);
    expect(t.closed).toEqual(["it went quiet for 60s after the 10 minute mark"]);
  });

  it("at its hard limit, waits for Claude's work for a while, then stops it", async () => {
    const t = setup();
    t.set({ working: true });
    const release = t.open.hold();
    await vi.advanceTimersByTimeAsync(3 * maxMs);
    expect(t.closingWhenDone).toEqual(["it reached the 30 minute limit"]);
    expect(t.closed).toEqual([]);
    await vi.advanceTimersByTimeAsync(limitGraceMs);
    expect(t.told).toEqual(["Sorry, that took too long, so I stopped it."]);
    expect(t.closed).toEqual(["it reached the 30 minute limit, and the agent was still working"]);
    release();
  });

  it("at its hard limit, closes at once with nothing being worked on", async () => {
    const t = setup();
    const release = t.open.hold();
    await vi.advanceTimersByTimeAsync(3 * maxMs);
    expect(t.closed).toEqual(["it reached the 30 minute limit"]);
    release();
  });

  it("starts no timer once stopped", async () => {
    const t = setup();
    t.open.stop();
    t.open.restart();
    t.open.hold()();
    await vi.advanceTimersByTimeAsync(4 * maxMs);
    expect(t.closed).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
