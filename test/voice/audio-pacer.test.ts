import { describe, expect, it } from "vitest";
import { createAudioPacer } from "../../src/voice/audio-pacer.js";

// 1 sample per millisecond keeps the numbers readable.
function setup(options: { burstMs?: number; heldBurstMs?: number; maxBacklogMs?: number } = {}) {
  let clock = 0;
  const timers: Array<{ at: number; callback: () => void; cancelled: boolean }> = [];
  const sent: number[] = [];
  const pacer = createAudioPacer({
    sampleRate: 1000,
    burstMs: options.burstMs ?? 100,
    heldBurstMs: options.heldBurstMs ?? 400,
    maxBacklogMs: options.maxBacklogMs ?? 300,
    speed: 1,
    tickMs: 10,
    now: () => clock,
    setTimer: (callback, ms) => {
      const timer = { at: clock + ms, callback, cancelled: false };
      timers.push(timer);
      return {
        cancel: () => {
          timer.cancelled = true;
        },
      };
    },
    send: (samples) => sent.push(samples.length),
  });
  const advance = (ms: number) => {
    const end = clock + ms;
    for (;;) {
      const due = timers
        .filter((timer) => !timer.cancelled && timer.at <= end)
        .sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      due.cancelled = true;
      clock = due.at;
      due.callback();
    }
    clock = end;
  };
  return { pacer, sent, advance, pending: () => timers.filter((timer) => !timer.cancelled) };
}

describe("audio pacer", () => {
  it("sends audio that arrives in real time straight through", () => {
    const { pacer, sent, advance } = setup();
    for (let i = 0; i < 5; i++) {
      pacer.push(new Int16Array(20));
      advance(20);
    }
    expect(sent).toEqual([20, 20, 20, 20, 20]);
  });

  it("spreads a burst out at real-time speed", () => {
    const { pacer, sent, advance } = setup();
    for (let i = 0; i < 10; i++) pacer.push(new Int16Array(20));
    expect(sent.reduce((a, b) => a + b, 0)).toBe(100);
    advance(50);
    expect(sent.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(160);
    advance(100);
    expect(sent.reduce((a, b) => a + b, 0)).toBe(200);
  });

  it("drops the oldest audio when it falls too far behind", () => {
    const { pacer, sent, advance } = setup({ burstMs: 20, maxBacklogMs: 60 });
    for (let i = 0; i < 10; i++) pacer.push(new Int16Array(20));
    advance(1000);
    // The first chunk went out at once; of the other nine, only the newest three were kept.
    expect(sent).toEqual([20, 20, 20, 20]);
  });

  it("never drops audio pushed with keep", () => {
    const { pacer, sent, advance } = setup({ burstMs: 20, maxBacklogMs: 60 });
    for (let i = 0; i < 10; i++) pacer.push(new Int16Array(20), { keep: true });
    pacer.push(new Int16Array(20));
    advance(1000);
    expect(sent.reduce((a, b) => a + b, 0)).toBe(220);
  });

  it("sends a chunk larger than the burst once the allowance is full", () => {
    const { pacer, sent } = setup({ burstMs: 50 });
    pacer.push(new Int16Array(80));
    expect(sent).toEqual([80]);
  });

  it("stops after clear", () => {
    const { pacer, sent, advance, pending } = setup({ burstMs: 20 });
    for (let i = 0; i < 5; i++) pacer.push(new Int16Array(20));
    pacer.clear();
    advance(1000);
    expect(sent).toEqual([20]);
    expect(pending()).toEqual([]);
  });

  it("sends what was held while the session started at once, up to the held burst", () => {
    const { pacer, sent, advance } = setup({ maxBacklogMs: 300 });
    // 380 ms said before the session was ready: under the held burst, so none of it waits.
    pacer.pushHeld(Array.from({ length: 19 }, () => new Int16Array(20)));
    expect(sent.reduce((a, b) => a + b, 0)).toBe(380);
    // What is said next is paced as usual and arrives in real time.
    for (let i = 0; i < 5; i++) {
      advance(20);
      pacer.push(new Int16Array(20));
    }
    advance(20);
    expect(sent.reduce((a, b) => a + b, 0)).toBe(480);
  });

  it("keeps held audio beyond the held burst and paces it", () => {
    const { pacer, sent, advance } = setup({ maxBacklogMs: 60 });
    pacer.pushHeld(Array.from({ length: 30 }, () => new Int16Array(20)));
    expect(sent.reduce((a, b) => a + b, 0)).toBe(400);
    // The other 200 ms are kept, however far behind, and go out at real-time speed.
    advance(100);
    expect(sent.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(520);
    advance(1000);
    expect(sent.reduce((a, b) => a + b, 0)).toBe(600);
  });

  it("leaves the usual burst for a little held audio", () => {
    const { pacer, sent } = setup();
    pacer.pushHeld([new Int16Array(20)]);
    // 80 ms of the 100 ms burst are left for what comes next.
    for (let i = 0; i < 5; i++) pacer.push(new Int16Array(20));
    expect(sent.reduce((a, b) => a + b, 0)).toBe(100);
  });
});
